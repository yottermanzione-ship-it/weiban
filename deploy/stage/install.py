"""Root helper limited to the isolated preview volume. No production writes or cloud requests."""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess as sp
import sys
import tarfile
import tempfile

ROOT = Path('/var/lib/weiban-stage')
DATA = ROOT / 'data'
VOLUME = ROOT / 'preview.ext4'
RELEASES = DATA / 'releases'
CAPACITY = 2 * 1024 ** 3
HOST_MIN = 8 * 1024 ** 3
MAX_ARCHIVE = 64 * 1024 ** 2
MAX_UNPACKED = 180 * 1024 ** 2
SHA = re.compile('[0-9a-f]{40}')
RUNTIME = {'app': 'weiban-bj-prod-app-1','pg':'weiban-bj-prod-postgres-1','edge':'weiban-bj-prod-caddy-1'}


def ensure(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def output(*args):
    return sp.check_output(args, text=True, timeout=45).strip()


def owned(path):
    s=path.lstat()
    return stat.S_ISDIR(s.st_mode) and s.st_uid==0 and s.st_mode & 0o077==0 and path.resolve()==path


def volume():
    ensure(owned(ROOT) and DATA.is_mount(), 'stage mount missing')
    ensure(VOLUME.is_file() and VOLUME.resolve()==VOLUME and VOLUME.stat().st_size==CAPACITY, 'invalid volume')
    loop=output('findmnt','-n','-o','SOURCE','--target',str(DATA))
    ensure(re.fullmatch(r'/dev/loop[0-9]+',loop), 'unexpected mount device')
    ensure(Path(output('losetup','-n','-O','BACK-FILE',loop))==VOLUME, 'wrong backing file')
    ensure(0<shutil.disk_usage(DATA).total<=CAPACITY,'uncapped space')


def prepare():
    if not ROOT.exists():
        ROOT.mkdir(mode=0o700)
    ensure(owned(ROOT),'unsafe base')
    if not DATA.exists():
        DATA.mkdir(mode=0o700)
    if not DATA.is_mount():
        ensure(owned(DATA) and not any(DATA.iterdir()),'mount path occupied')
        if not VOLUME.exists():
            # O_EXCL prevents formatting an existing device, file or link.
            with VOLUME.open('xb') as f:
                f.truncate(CAPACITY)
            sp.run(['mkfs.ext4','-q','-m','1','-L','weiban-preview',str(VOLUME)],check=True,timeout=60)
        ensure(VOLUME.is_file() and VOLUME.resolve()==VOLUME and VOLUME.stat().st_size==CAPACITY,'unknown backing')
        ensure(output('blkid','-s','LABEL','-o','value',str(VOLUME))=='weiban-preview','label mismatch')
        sp.run(['mount','-t','ext4','-o','loop,nodev,nosuid,noexec,noatime',str(VOLUME),str(DATA)],check=True)
    volume()
    for name,uid in [('pg',999),('media',1000),('quota',1000),('releases',0),('rollback',0)]:
        folder=DATA/name
        if not folder.exists():
            folder.mkdir(mode=0o700)
            os.chown(folder,uid,uid)
            if name=='quota':
                ledger=folder/'issued.json'
                ledger.write_text('[]')
                os.chown(ledger,uid,uid)
        ensure(folder.is_dir() and folder.resolve()==folder and folder.stat().st_uid==uid,'bad data path')
    ensure((DATA/'quota/issued.json').is_file(),'missing SMS quota')
    print('Preview data volume ready, 2 GiB maximum')


def check_runtime(base):
    ensure(SHA.fullmatch(base),'runtime ref invalid')
    names={}
    for k,c in RUNTIME.items():
        ref=output('docker','inspect','-f','{{.Config.Image}}',c)
        actual=output('docker','inspect','-f','{{.Image}}',c)
        if k!='pg':
            ensure(ref=='weiban-bj-release/'+k+':'+base,'runtime has changed')
        ensure(re.fullmatch('[a-z0-9./:_-]+',ref) and
               output('docker','image','inspect','-f','{{.Id}}',ref)==actual,'image drift')
        names[k]=ref
    return names


def safe_name(name):
    path=PurePosixPath(name)
    return (not path.is_absolute() and path.as_posix()==name and len(path.parts)>1 and
            path.parts[0] in {'web','dist','drizzle','tools'} and '..' not in path.parts and
            '\\' not in name and not any(ord(c)<32 for c in name))


def unpack(raw,sha,base):
    ensure(SHA.fullmatch(sha) and SHA.fullmatch(base),'invalid refs')
    ensure(len(raw)<=MAX_ARCHIVE and shutil.disk_usage(DATA).free>MAX_UNPACKED+200*1024**2,'space check failed')
    path=RELEASES/sha
    ensure(not path.exists(),'This source is already staged. Do not overwrite a tested build.')
    with tempfile.TemporaryDirectory(prefix='.prepare-',dir=RELEASES) as tmp:
        destination=Path(tmp)
        with tarfile.open(fileobj=io.BytesIO(raw),mode='r:gz') as tar:
            members=tar.getmembers()
            ensure(len(members)<9000 and sum(i.size for i in members)<=MAX_UNPACKED,'oversize')
            ensure(len(members)==len({i.name for i in members}) and all(i.isfile() for i in members),'non-file entry')
            spec=json.load(tar.extractfile('preview.json'))
            ensure((spec['source'],spec['runtime'])==(sha,base),'source mismatch')
            expected=spec['sha256']
            ensure(set(expected)=={m.name for m in members}-{'preview.json'},'extra item')
            ensure({'tools/compose.yaml','tools/Caddyfile','tools/door/gate.mjs','tools/sms/relay.mjs','web/index.html','dist/main.js','dist/migrate.js'}<=set(expected),'missing files')
            for item in members:
                data=tar.extractfile(item).read()
                name=item.name
                if name!='preview.json':
                    ensure(safe_name(name) and hashlib.sha256(data).hexdigest()==expected[name],'integrity error')
                file=destination/name
                file.parent.mkdir(mode=0o755,parents=True,exist_ok=True)
                with file.open('xb') as f:
                    f.write(data)
                file.chmod(0o444)
        for d in destination.rglob('*'):
            if d.is_dir():
                d.chmod(0o755)
        destination.chmod(0o755)
        destination.rename(path)
    print('Files verified',sha,len(expected))


def install(sha,base,digest):
    volume()
    names=check_runtime(base)
    ensure(re.fullmatch('[0-9a-f]{64}',digest),'invalid digest')
    raw=sys.stdin.buffer.read(MAX_ARCHIVE+1)
    ensure(hashlib.sha256(raw).hexdigest()==digest,'transfer mismatch')
    unpack(raw,sha,base)
    build=RELEASES/sha
    env='WB_BUILD='+sha+'\n'+''.join('WB_'+k.upper()+'_IMAGE='+v+'\n' for k,v in names.items())
    (build/'preview.env').write_text(env)
    cmd=['docker','compose','-p','weiban-preprod','--project-directory',str(ROOT),'--env-file',str(build/'preview.env'),'-f',str(build/'tools/compose.yaml'),'config','--quiet']
    sp.run(cmd,check=True,timeout=30)
    print('Preview manifest ready')


if __name__=='__main__':
    os.umask(0o077)
    ensure(os.getuid()==0 and shutil.disk_usage('/var/lib').free>HOST_MIN,'insufficient resources')
    if sys.argv[1:]==['prepare']:
        prepare()
    elif len(sys.argv)==5 and sys.argv[1]=='install':
        install(*sys.argv[2:])
    elif sys.argv[1:]==['verify']:
        volume()
        print('Preview volume verified')
    else:
        raise SystemExit('preview helper: prepare | verify | install <source> <runtime> <sha256>')
