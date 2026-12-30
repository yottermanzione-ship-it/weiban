"""Provision once on an isolated preview host, using a protected JSON stream via stdin.

Never use a production owner AccessKey, or pass individual settings on the command line.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile

BASE=Path('/var/lib/weiban-stage')
ROOT=BASE/'sealed'


def encode(obj):
    return json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode('utf-8')


def phone_mac(key,number):
    return hmac.new(bytes.fromhex(key),encode(['test','aliyun','phone',number]),hashlib.sha256).hexdigest()


def provision(input_data):
    if set(input_data)!={'id','secret','sign','phone','target','version','passDigest','purpose'} or input_data['version']!=1:
        raise ValueError('invalid input format')
    if input_data['target']!='test.weiban.online' or input_data['purpose']!='weiban-sms-test':
        raise ValueError('preview settings required')
    if not (re.fullmatch('[a-f0-9]{64}',input_data['passDigest']) and
            re.fullmatch('1[3-9][0-9]{9}',input_data['phone']) and
            re.fullmatch(r'[^\s]{1,40}',input_data['sign']) and
            all(re.fullmatch(r'[a-zA-Z0-9_./+=-]{12,128}',input_data[k]) for k in ['id','secret'])):
        raise ValueError('invalid protected settings')
    # Separate credential files so the web, business service, database and relay do not share access.
    password,index_key,token=[secrets.token_hex(32) for _ in range(3)]
    app={'environment':'test','mode':'aliyun','signature':input_data['sign'],'relayToken':token,
         'indexKey':index_key,'allowedPhoneMac':phone_mac(index_key,input_data['phone']),'dailyLimit':20}
    cloud={'environment':'test','signature':input_data['sign'],'token':token,'allowed':input_data['phone'],
           'id':input_data['id'],'secret':input_data['secret']}
    gate={'key':secrets.token_hex(32),'digest':input_data['passDigest']}
    return {'pg/db':password.encode(),
            'app/url':('postgres://wb_stage:'+password+'@pg:5432/weiban_stage').encode(),
            'app/kek':secrets.token_hex(32).encode(),'app/phone.json':encode(app),
            'sms/cloud.json':encode(cloud),'gate/gate.json':encode(gate)}


def main():
    if os.geteuid()!=0 or not (BASE/'data').is_mount() or BASE.resolve()!=BASE or BASE.stat().st_uid or BASE.stat().st_mode&0o077:
        raise RuntimeError('unexpected preview path')
    if ROOT.exists() or ROOT.is_symlink():
        raise RuntimeError('preserve existing credentials')
    entries=provision(json.loads(sys.stdin.buffer.read(4096)))
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='.sealed-',dir=BASE) as tmp:
        for name,data in entries.items():
            file=Path(tmp)/name
            uid=999 if name.startswith('pg/') else 1000
            file.parent.mkdir(mode=0o700,exist_ok=True)
            with file.open('xb') as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            file.chmod(0o400)
            os.chown(file,uid,uid)
        for folder in Path(tmp).iterdir():
            os.chown(folder,999 if folder.name=='pg' else 1000,999 if folder.name=='pg' else 1000)
            folder.chmod(0o500)
        Path(tmp).rename(ROOT)
    print('Isolated SMS and access credentials installed')


if __name__=='__main__':
    try:
        main()
    except Exception:
        raise SystemExit('Could not provision test settings. No values shown.') from None
