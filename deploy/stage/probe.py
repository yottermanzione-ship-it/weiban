"""Read-only preview boundary checks. Receives a temporary test pass from stdin. Never sends SMS."""
import http.client
import json
import ssl
import ipaddress
import subprocess
import sys
import urllib.parse


def require(value,reason):
    if not value:
        raise SystemExit('preview check failed: '+reason)


def probe(secret,public=False):
    host='test.weiban.online'
    assert_target = None
    if not public:
        def inspect(name):
            return json.loads(subprocess.check_output(['docker','inspect','-f','{{json .NetworkSettings.Networks}}',name],timeout=10))
        edge=inspect('weiban-preprod-edge-1')
        require(set(edge)=={'weiban-preprod_internal','weiban-preprod_guard','weiban-preprod_front'},'preview-only networks')
        api=inspect('weiban-preprod-app-1')
        require(set(api)=={'weiban-preprod_internal','weiban-preprod_phone','weiban-preprod_data'},'API isolation')
        expected=api['weiban-preprod_internal']['IPAddress']
        lookup=subprocess.check_output(['docker','exec','weiban-preprod-edge-1','getent','hosts','weiban-preview-api'],timeout=8,text=True)
        require({line.split()[0] for line in lookup.splitlines()}=={expected},'preview API target')
        assert_target=edge['weiban-preprod_front']['IPAddress']
        require(ipaddress.IPv4Address(assert_target).is_private and ipaddress.IPv4Address(expected).is_private,'private service IP')
    def fetch(path,method='GET',headers=None,body=None):
        if public:
            conn=http.client.HTTPSConnection(host,timeout=12,context=ssl.create_default_context())
        else:
            conn=http.client.HTTPConnection(assert_target,8080,timeout=12)
        try:
            conn.request(method,path,body,{'Host':host,**(headers or {})})
            res=conn.getresponse()
            data=res.read(524288)
            return res.status,res.headers,data
        finally:
            conn.close()
    status,headers,html=fetch('/',headers={'Accept':'text/html'})
    require(status==401 and '测试口令'.encode() in html and b'__preview/entrance.css' in html,'entrance')
    require('no-store' in headers.get('Cache-Control',''),'uncached')
    require(fetch('/__preview/entrance.css')[0]==200,'entrance style')
    for path in ['/health','/api/v1/auth/phone/status','/api/v1/me/phone','/assets/test.js','/build-info.json']:
        require(fetch(path)[0]==403,'access isolation')
    require(fetch('/api/v1/auth/phone/status',method='POST',body=b'{}')[0]==403,'unauthorized client')
    status,headers,_=fetch('/__preview/enter','POST',{'Origin':'https://'+host,'Content-Type':'application/x-www-form-urlencoded'},urllib.parse.urlencode({'pass':secret}))
    require(status==303 and headers.get('Location')=='/','enter')
    cookie=headers['Set-Cookie']
    require(all(s in cookie for s in ['__Host-wbPreview=','Secure','HttpOnly','SameSite=Lax']),'access cookie')
    verified={'Cookie':cookie.split(';')[0]}
    require(fetch('/',headers=verified)[0]==200,'application')
    status,_,body=fetch('/health',headers=verified)
    require(status==200 and json.loads(body).get('status')=='ok','API health')
    status,_,body=fetch('/api/v1/auth/phone/status',headers=verified)
    data=json.loads(body)
    require(status==200 and data['environment']=='test' and data['mode']=='aliyun' and bool(data['signature'])
            and data.get('registration') is True and data.get('passwordReset') is True
            and set(data)=={'environment','mode','signature','registration','passwordReset','bindingPolicy'},'SMS config')
    policy=data['bindingPolicy']
    require(policy.get('requiredAt')=='2027-01-06T16:00:00.000Z'
            and isinstance(policy.get('required'),bool) and type(policy.get('secondsUntilRequired')) is int
            and policy['secondsUntilRequired']>=0
            and policy['required']==(policy['secondsUntilRequired']==0),'binding deadline')
    require(fetch('/api/v1/me/phone',headers=verified)[0]==401,'access cookie must not grant a user session')
    require(fetch('/api/v1/characters?limit=50',headers=verified)[0]==401,'query must reach API without user privileges')
    require(fetch('/api/v1/characters?limit=50')[0]==403,'query must not bypass access')
    for path in ['/admin','/api/v1/admin/users','/api/v1/billing/scan/orders','/api/v1/channels','/api/v1/Channels','/api/v1/Admin/users','/api/v1/Push/vapid-public-key','/api/v1/Billing/scan/options','/sw.js']:
        require(fetch(path,headers=verified)[0]==404,'isolated test site')
    status,_,body=fetch('/build-info.json',headers=verified)
    require(status==200 and json.loads(body).get('versionCode'),'Web version')
    print('Test entrance, access boundary, API, web and SMS availability passed. No SMS submitted.')


if __name__=='__main__':
    require(sys.argv[1:] in [[],['--public']],'arguments')
    probe(sys.stdin.buffer.readline(256).decode('ascii').strip(),bool(sys.argv[1:]))
