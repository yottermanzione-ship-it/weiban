#!/usr/bin/python3
"""Apply an exact, locally built release to the active Beijing Compose project."""
import argparse
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import time

ROOT = Path("/var/lib/weiban-beijing-prod")
PROJECT = ROOT / "project"
RECEIPT = ROOT / "downloads/weiban-release.txt"
DOCKER = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
ROLES = {"app": "app", "edge": "caddy"}
REVISION = "org.opencontainers.image.revision"
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
MANIFESTS = {"application/vnd.oci.image.manifest.v1+json",
             "application/vnd.docker.distribution.manifest.v2+json"}
INDEXES = {"application/vnd.oci.image.index.v1+json",
           "application/vnd.docker.distribution.manifest.list.v2+json"}
METADATA_LIMIT = 4 * 1024 * 1024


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


def blob(digest):
    require(isinstance(digest, str) and DIGEST.fullmatch(digest), "Invalid OCI digest")
    return "blobs/sha256/"+digest[7:]


def read_metadata(archive, member):
    require(member.isreg() and member.size <= METADATA_LIMIT, "Invalid archive image metadata")
    with archive.extractfile(member) as stream:
        return stream.read()


def release_images(archive, release):
    members = {m.name: m for m in archive.getmembers() if not m.isdir()}
    require(len(members) == sum(not m.isdir() for m in archive.getmembers()),
            "Duplicate image archive entry")
    legacy = json.loads(read_metadata(archive, members["manifest.json"]))
    targets = {role: release[role] for role in ROLES}
    source_indexes, manifests, images = {}, {}, {}
    for name, member in members.items():
        if not re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", name) or member.size > METADATA_LIMIT:
            continue
        require(member.isreg(), "Invalid OCI blob entry")
        with archive.extractfile(member) as stream:
            if stream.read(1) != b"{":
                continue
            raw = b"{"+stream.read()
        try:
            manifest = json.loads(raw)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 2:
            continue
        manifest_id = "sha256:"+name.rsplit("/", 1)[1]
        if manifest.get("mediaType") in MANIFESTS:
            manifests[manifest_id] = (manifest, raw, member)
        elif manifest.get("mediaType") in INDEXES and manifest_id in targets.values():
            require(hashlib.sha256(raw).hexdigest() == manifest_id[7:], "OCI image index digest mismatch")
            candidates = [entry for entry in manifest["manifests"]
                          if entry.get("platform", {}).get("os") == "linux" and
                          entry.get("platform", {}).get("architecture") == "amd64"]
            require(len(candidates) == 1 and candidates[0]["mediaType"] in MANIFESTS,
                    "OCI image index must contain an unambiguous linux/amd64 image")
            source_indexes[manifest_id] = candidates[0]

    for manifest_id, (manifest, raw, member) in manifests.items():
        config_id = manifest["config"]["digest"]
        for role, expected in targets.items():
            index_entry = source_indexes.get(expected)
            if index_entry:
                if index_entry["digest"] != manifest_id:
                    continue
                require(index_entry["size"] == member.size and index_entry["mediaType"] == manifest["mediaType"],
                        "OCI index and image manifest disagree for "+role)
            elif expected not in (config_id, manifest_id):
                continue
            require(role not in images and hashlib.sha256(raw).hexdigest() == manifest_id[7:],
                    "Ambiguous or invalid OCI manifest for "+role)
            config_path = blob(config_id)
            layers = [blob(layer["digest"]) for layer in manifest["layers"]]
            require(any(item["Config"] == config_path and item["Layers"] == layers for item in legacy),
                    "Docker and OCI manifests disagree for "+role)
            for desc in [manifest["config"], *manifest["layers"]]:
                entry = members[blob(desc["digest"])]
                require(entry.isreg() and entry.size == desc["size"], "Invalid OCI blob size")
            raw_config = read_metadata(archive, members[config_path])
            require(hashlib.sha256(raw_config).hexdigest() == config_id[7:], "OCI config digest mismatch")
            cfg = json.loads(raw_config)
            require(cfg["config"]["Labels"][REVISION] == release["commit"] and
                    (cfg["os"], cfg["architecture"]) == ("linux", "amd64"),
                    "Packaged image revision or platform mismatch for "+role)
            images[role] = {
                "tag": "weiban-bj-release/"+role+":"+release["commit"],
                "descriptor": {"mediaType": manifest["mediaType"], "digest": manifest_id,
                               "size": member.size},
                "config": config_id,
                "index": expected if index_entry else None,
                "layers": layers,
                "diff_ids": cfg["rootfs"]["diff_ids"],
            }
    require(images.keys() == ROLES.keys() and images["app"]["config"] != images["edge"]["config"],
            "Image archive must contain distinct app and edge images")
    return images


def write_named_archive(source, stream, images):
    # Docker's classic importer uses manifest.json. Its containerd importer uses index.json.
    index = {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json",
             "manifests": []}
    legacy, blobs = [], set()
    for image in images.values():
        tag = image["tag"]
        desc = image["descriptor"]
        index["manifests"].append(dict(desc, annotations={
            "io.containerd.image.name": "docker.io/"+tag,
            "org.opencontainers.image.ref.name": tag.rsplit(":", 1)[1],
        }))
        legacy.append({"Config": blob(image["config"]), "RepoTags": [tag], "Layers": image["layers"]})
        blobs.update([blob(desc["digest"]), blob(image["config"]), *image["layers"]])
        if image["index"]:
            blobs.add(blob(image["index"]))
    with tarfile.open(fileobj=stream, mode="w|") as output:
        for name, obj in [("index.json", index), ("manifest.json", legacy),
                          ("oci-layout", {"imageLayoutVersion": "1.0.0"})]:
            data = json.dumps(obj).encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            output.addfile(info, io.BytesIO(data))
        for member in source.getmembers():
            if member.name in blobs:
                with source.extractfile(member) as data:
                    output.addfile(member, data)


def load_images(source, images):
    with subprocess.Popen(DOCKER+["load"], stdin=subprocess.PIPE) as process:
        with process.stdin:
            write_named_archive(source, process.stdin, images)
        require(process.wait() == 0, "Docker could not load the release images")


def verify_image(reference, image, commit):
    info = json.loads(docker("image", "inspect", "-f", "{{json .}}", reference, capture=True))
    ids = image_ids(image)
    descriptor = info.get("Descriptor")
    require(info["Id"] in ids and
            (not descriptor or descriptor["digest"] in ids[1:]) and
            info["Config"]["Labels"][REVISION] == commit and
            (info["Os"], info["Architecture"]) == ("linux", "amd64") and
            info["RootFS"]["Layers"] == image["diff_ids"],
            "Unexpected image content for "+image["tag"])


def image_ids(image):
    return (image["config"], image["descriptor"]["digest"]) + ((image["index"],) if image["index"] else ())


def verify_running(env, images, commit):
    for role, service in ROLES.items():
        image = images[role]
        actual = service_image(env, service)
        require(actual in image_ids(image),
                "Unexpected running image for "+service)
        verify_image(actual, image, commit)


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
    with tarfile.open(package/"images.tar", mode="r:") as source:
        apply_archive(source, m, want, check_only)


def apply_archive(source, m, want, check_only):
    images = release_images(source, m)
    commit = m["commit"]
    live = re.findall(r"^sourceCommit=([a-f0-9]{40})$", RECEIPT.read_text(), re.MULTILINE)
    require(len(live) == 1 and live[0] in (commit, m["previous"]), "Release is out of date")
    env = PROJECT/"images.env"
    if live[0] == commit:
        verify_running(env, images, commit)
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
    load_images(source, images)
    tags = {"PROD_"+role.upper(): image["tag"] for role, image in images.items()}
    for image in images.values():
        verify_image(image["tag"], image, commit)
    new = state/"next.env"
    put(new, update_env((state/"before.env").read_bytes(), tags))
    compose(new, "config", "--quiet")
    if m["migrations"]:
        compose(env, "stop", "--timeout", "180", "app")
        compose(new, "run", "--pull","never","--rm","--no-deps","-T","migrate")
    try:
        compose(new, "up","-d","--no-build","--pull","never","--no-deps","--wait",
                "--wait-timeout","180","app","caddy")
        verify_running(new, images, commit)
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
