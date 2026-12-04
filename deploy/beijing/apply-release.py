#!/usr/bin/python3
"""Apply an exact, locally built release to the active Beijing Compose project."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

ROOT = Path("/var/lib/weiban-beijing-prod")
PROJECT = ROOT / "project"
RECEIPT = ROOT / "downloads/weiban-release.txt"
DOCKER = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def put(path, data, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
            os.replace(temp, path)
            fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temp.unlink(missing_ok=True)


def docker(*args, capture=False):
    result = subprocess.run(DOCKER + list(map(str, args)), check=True,
                            stdout=subprocess.PIPE if capture else None, text=True)
    return result.stdout.strip() if capture else None


def compose(env, *args, capture=False):
    return docker("compose", "-p", "weiban-bj-prod", "--project-directory", PROJECT,
                  "--env-file", env, "-f", PROJECT/"compose.yaml", "-f", PROJECT/"live.json",
                  *args, capture=capture)


def service_image(env, service):
    cid = compose(env, "ps", "-q", service, capture=True)
    require(bool(re.fullmatch(r"[a-f0-9]{12,64}", cid)), "Expected one running "+service)
    return docker("inspect", "-f", "{{.Image}}", cid, capture=True)


def update_env(old, tags):
    lines = old.decode("utf-8").splitlines()
    for name, value in tags.items():
        indices = [i for i, line in enumerate(lines) if line.startswith(name+"=")]
        require(len(indices) == 1, "Unexpected image configuration for "+name)
        lines[indices[0]] = name+"="+value
    return ("\n".join(lines)+"\n").encode()


def verify_health():
    result = subprocess.check_output([
        "curl", "--noproxy", "*", "--fail", "--silent", "--show-error", "--max-time", "15",
        "--resolve", "app.weiban.online:443:127.0.0.1", "https://app.weiban.online/health"])
    h = json.loads(result)
    require(h["status"] == "ok" and h["role"] == "all" and h["checks"]["database"]["ok"]
            and h["checks"]["crypto"]["configured"], "Beijing production health failed")


def latest_backup():
    bundles = sorted(Path("/var/backups/weiban-beijing").glob("weiban-*/manifest.txt"),
                     key=lambda p: p.stat().st_mtime, reverse=True)
    for m in bundles:
        if m.stat().st_mtime < time.time()-86400:
            break
        if (m.read_text().splitlines()[:1] == ["weiban-backup-v1"] and
                all((m.parent/n).is_file() and (m.parent/n).stat().st_size > 0
                    for n in ("database.dump.age", "media.tar.age", "SHA256SUMS"))):
            return m.parent
    return None


def apply(package, want, check_only):
    require(os.geteuid() == 0, "Root on the production server is required")
    require((ROOT/"ownership-claimed").is_file() and (ROOT/"records/active").is_file()
            and not (ROOT/"fenced").exists(), "This host does not hold production ownership")
    require(package.resolve(strict=True) == package and package.stat().st_uid == 0
            and package.stat().st_mode & 0o077 == 0, "Use a private root-owned package directory")
    for filename in ["release.json", "images.tar"]:
        p = package/filename
        require(p.is_file() and p.resolve() == p and p.stat().st_uid == 0 and
                p.stat().st_mode & 0o022 == 0, "Untrusted input: "+filename)
    require(sha(package/"release.json") == want, "Release manifest SHA256 mismatch")
    m = json.loads((package/"release.json").read_bytes())
    require(m.get("version") == 1 and type(m.get("migrations")) is bool and
            all(re.fullmatch(r"[a-f0-9]{40}", m[k]) for k in ("previous","commit")) and
            all(re.fullmatch(r"sha256:[a-f0-9]{64}", m[k]) for k in ("app","edge")),
            "Invalid release manifest")
    require(sha(package/"images.tar") == m["archiveSha256"], "Image archive SHA256 mismatch")
    commit = m["commit"]
    live = re.findall(r"^sourceCommit=([a-f0-9]{40})$", RECEIPT.read_text(), re.MULTILINE)
    require(len(live) == 1 and live[0] in (commit, m["previous"]), "Release is out of date")
    env = PROJECT/"images.env"
    if live[0] == commit:
        require(service_image(env,"app") == m["app"] and service_image(env,"caddy") == m["edge"],
                "Commit is active with different images")
        verify_health()
        print("Verified active release", commit)
        return
    if check_only:
        verify_health()
        print("Verified package and target", live[0], "->", commit)
        return
    state = ROOT/"releases"/commit
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(not (state/"manifest.sha256").exists() or (state/"manifest.sha256").read_text()==want,
            "Another build was already staged for this commit")
    put(state/"manifest.sha256",want.encode())
    if not (state/"before.env").exists():
        put(state/"before.env",env.read_bytes())
    else:
        require(env.read_bytes() in [(state/"before.env").read_bytes(),
                (state/"next.env").read_bytes() if (state/"next.env").exists() else None],
                "Configuration changed since this release started")
    if not (state/"backed-up").is_file():
        verify_health()
        if m["migrations"] or not latest_backup():
            # This process holds the production mutex. The backup uses its own inner lock.
            settings = dict(os.environ, BACKUP_LOCK_FILE=str(state/"backup.lock"))
            subprocess.run(["bash", str(ROOT/"program/beijing-backup.sh")], env=settings, check=True)
        saved = latest_backup()
        require(saved is not None, "A recent complete backup is required")
        put(state/"backed-up",(str(saved)+"\n").encode())
    docker("load", "-i", package/"images.tar")
    tags = {}
    for role in ("app","edge"):
        revision = docker("image","inspect","-f",
                          '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                          m[role],capture=True)
        require(revision == commit, "Image revision mismatch")
        tag = "weiban-bj-release/"+role+":"+commit
        docker("tag",m[role],tag)
        tags["PROD_"+role.upper()] = tag
    new = state/"next.env"
    put(new, update_env((state/"before.env").read_bytes(), tags))
    compose(new, "config", "--quiet")
    if m["migrations"]:
        compose(env, "stop", "--timeout", "180", "app")
        compose(new, "run", "--pull","never","--rm","--no-deps","-T","migrate")
    try:
        compose(new, "up","-d","--no-build","--pull","never","--no-deps","--wait",
                "--wait-timeout","180","app","caddy")
        require(service_image(new,"app") == m["app"] and service_image(new,"caddy") == m["edge"],
                "Unexpected running images")
        verify_health()
    except Exception:
        if not m["migrations"]:
            compose(state/"before.env","up","-d","--no-build","--pull","never","--no-deps",
                    "--wait","--wait-timeout","180","app","caddy")
            verify_health()
        raise
    put(env, new.read_bytes())
    put(RECEIPT, ("sourceCommit="+commit+"\n").encode(), 0o644)
    put(state/"active", json.dumps(m,sort_keys=True).encode())
    print("Beijing is serving", commit)


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("package",type=Path,help="Root-owned verified release directory")
    args.add_argument("manifest_sha256",help="Digest from the trusted build workstation")
    args.add_argument("--check", action="store_true")
    a = args.parse_args()
    for key in ["DOCKER_CONTEXT","DOCKER_HOST","COMPOSE_FILE","COMPOSE_PROFILES",
                "PROD_APP","PROD_EDGE","PROD_PG"]:
        os.environ.pop(key,None)
    os.umask(0o077)
    with open("/run/weiban-beijing-prod.lock","a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        apply(a.package,a.manifest_sha256,a.check)
