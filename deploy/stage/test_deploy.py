"""Synthetic-only preview package and provisioning checks."""
import hashlib
import hmac
import json
import pathlib
import secrets
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from provision import provision
from install import safe_name


class PreviewChecks(unittest.TestCase):
    def setUp(self):
        self.inputs = dict(version=1,target='test.weiban.online',purpose='weiban-sms-test',
                           passDigest=secrets.token_hex(32),phone='19900000007',sign='测试签名',
                           id=secrets.token_hex(16),secret=secrets.token_hex(20))

    def test_binding(self):
        settings=provision(self.inputs)
        app=json.loads(settings['app/phone.json'])
        relay=json.loads(settings['sms/cloud.json'])
        self.assertEqual(relay['token'],app['relayToken'])
        bits=json.dumps(['test','aliyun','phone',self.inputs['phone']],separators=(',',':')).encode()
        self.assertEqual(hmac.new(bytes.fromhex(app['indexKey']),bits,hashlib.sha256).hexdigest(),app['allowedPhoneMac'])
        self.assertEqual(self.inputs['passDigest'],json.loads(settings['gate/gate.json'])['digest'])
        for name,data in settings.items():
            if name!='sms/cloud.json':
                for field in ['secret','id','phone']:
                    self.assertNotIn(self.inputs[field].encode(),data)
            if not name.startswith('app/'):
                self.assertNotIn(app['indexKey'].encode(),data)
        self.assertNotEqual(provision(self.inputs)['app/kek'],settings['app/kek'])

    def test_rejected_input(self):
        for patch in [dict(target='app.weiban.online'),dict(phone='+8619900000007'),
                      dict(purpose='admin'),dict(extra=True),dict(passDigest='0'),dict(secret='')]:
            with self.subTest(field=list(patch)),self.assertRaises(ValueError):
                provision({**self.inputs,**patch})

    def test_private_networks_and_explicit_targets(self):
        src=pathlib.Path(__file__).parent
        compose=(src/'compose.yaml').read_text(encoding='utf-8')
        proxy=(src/'Caddyfile').read_text(encoding='utf-8')
        self.assertNotIn('weiban-bj-prod',compose)
        self.assertNotIn('external: true',compose)
        self.assertNotIn('ports:',compose)
        self.assertNotIn(' app:3000',proxy)
        self.assertIn('uri /check?',proxy)
        self.assertIn('path_regexp restricted (?i)',proxy)
        self.assertIn('weiban-preview-api:3000',proxy)
        self.assertIn('weiban-preview-door:9081',proxy)
        self.assertIn('aliases: [weiban-preview-api]',compose)
        self.assertIn('aliases: [weiban-preview-edge]',compose)
        self.assertIn('front: { internal: true }',compose)
        self.assertLess(proxy.index('forward_auth'),proxy.index('reverse_proxy @backend'))

    def test_paths(self):
        for p in ['web/index.html','dist/main.js','tools/sms/relay.mjs','drizzle/meta/_journal.json']:
            self.assertTrue(safe_name(p))
        for p in ['../sealed/app/url','/srv/web','tools/../../data','tools//sms/relay',
                  'tools/./main','data/pg','web/../drizzle/db','tools/..\\outside']:
            self.assertFalse(safe_name(p))


if __name__=='__main__':
    unittest.main()
