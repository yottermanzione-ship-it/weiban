"""Prepare a clean, source-bound preview from the release build. Never include .env or private files."""
from __future__ import annotations

import hashlib
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tarfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
TOOLS = ROOT / "deploy/stage"


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args], text=True).strip()


def make(output: pathlib.Path, base: str):
    if not re.fullmatch("[a-f0-9]{40}", base):
        raise ValueError("A full runtime source commit is required")
    if git("status", "--porcelain"):
        raise RuntimeError("Uncommitted files")
    git("merge-base", "--is-ancestor", base, "HEAD")
    # A new runtime image must be prepared if the external dependency graph changes.
    git("diff", "--exit-code", "--no-patch", base, "HEAD", "--", ":(glob)**/package.json",
        ":!deploy/stage/**", "pnpm-lock.yaml", "pnpm-workspace.yaml", "deploy/prod/Dockerfile",
        ".nvmrc", ".npmrc", "apps/server/scripts/build.mjs", "patches")
    sha=git("rev-parse", "HEAD")
    names={}
    def put(src, dest):
        if (not src.is_file() or src.is_symlink() or src.resolve()!=src.absolute()
                or not src.resolve().is_relative_to(ROOT) or dest in names
                or pathlib.PurePosixPath(dest).is_absolute() or ".." in dest.split("/")
                or re.search(r"(^|/)(\.env|\.npmrc|\.git)(\.|/|$)|\.(key|pem|pfx|sqlite|dpapi|node)$",dest,re.I)):
            raise ValueError(f"Invalid preview resource: {dest}")
        names[dest]=src
    for file in ("main.js","migrate.js","identity.js","seed-presets.js"):
        put(ROOT/"apps/server/dist"/file, "dist/"+file)
    for file in ("gate.mjs","entrance.html","entrance.css"):
        put(TOOLS/file, "tools/door/"+file)
    for file in ("Caddyfile","compose.yaml","site.caddy","sms/relay.mjs","sms/package.json","sms/package-lock.json"):
        put(TOOLS/file, "tools/"+file)
    photos=ROOT/"apps/server/assets/public-moments"
    for path in sorted(photos.iterdir()):
        if path.suffix==".webp" or path.name in {"manifest.json","chat-photos.json"}:
            if not git("ls-files","--",path.relative_to(ROOT).as_posix()):
                raise ValueError("Untracked bundled photo")
            put(path,"tools/bundled-photos/"+path.name)
    for path in sorted((ROOT/"apps/server/drizzle").glob("*.sql")):
        put(path,"drizzle/"+path.name)
    put(ROOT/"apps/server/drizzle/meta/_journal.json","drizzle/meta/_journal.json")
    web=ROOT/"apps/web/dist"
    for path in sorted(web.rglob("*")):
        if path.is_file() and not path.name.endswith(".map"):
            put(path,"web/"+path.relative_to(web).as_posix())
    deps=TOOLS/"sms/node_modules"
    lock=json.loads((TOOLS/"sms/package-lock.json").read_text(encoding="utf-8"))["packages"]
    if not (deps/"@alicloud/dypnsapi20170525/dist/client.js").is_file():
        raise ValueError("Run npm ci --ignore-scripts in deploy/stage/sms")
    for entry,expected in lock.items():
        if not entry:
            continue
        if not expected.get("integrity") or not expected["resolved"].startswith("https://registry.npmjs.org/"):
            raise ValueError("Unexpected registry")
        folder=TOOLS/"sms"/entry
        if json.loads((folder/"package.json").read_text(encoding="utf-8"))["version"]!=expected["version"]:
            raise ValueError("Dependency differs from lockfile")
        for path in sorted(folder.rglob("*")):
            if not path.is_file() or path.suffix==".map" or "node_modules" in path.relative_to(folder).parts:
                continue
            put(path,"tools/sms/"+path.relative_to(TOOLS/"sms").as_posix())
    if not {"web/index.html","web/build-info.json","drizzle/0200_phone_login.sql"}<=names.keys():
        raise RuntimeError("Release build incomplete")
    manifest={"source":sha,"runtime":base,"sha256":{}}
    if output.resolve().is_relative_to(ROOT):
        raise ValueError("Write the archive outside of the checkout")
    with tarfile.open(output,"x:gz",format=tarfile.PAX_FORMAT,compresslevel=5) as tar:
        def item(name,data):
            h=tarfile.TarInfo(name)
            h.size=len(data)
            h.mode=0o444
            tar.addfile(h,io.BytesIO(data))
        for name,file in names.items():
            data=file.read_bytes()
            manifest["sha256"][name]=hashlib.sha256(data).hexdigest()
            item(name,data)
        item("preview.json",json.dumps(manifest,sort_keys=True).encode())
    print("Preview",sha,len(names),"files",output.stat().st_size,"bytes",hashlib.sha256(output.read_bytes()).hexdigest())


if __name__=="__main__":
    make(pathlib.Path(sys.argv[1]),sys.argv[2])
