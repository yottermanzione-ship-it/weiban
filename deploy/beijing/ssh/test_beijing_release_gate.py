"""Offline checks in a disposable Linux container with OpenSSH and age installed."""

import base64
import contextlib
import fcntl
import hashlib
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = spec_from_loader('gate', SourceFileLoader('gate', str(Path(__file__).with_name('weiban-beijing-release'))))
gate = module_from_spec(spec)
spec.loader.exec_module(gate)

OLD = 'a' * 40
NEW = 'b' * 40
URL = 'https://artifact.blob.core.windows.net/release.zip?sig=synthetic-test-only'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def b64(data):
    return base64.b64encode(data).decode('ascii')


class ArchiveSource:
    def __init__(self, data):
        self.data = data
        self.calls = 0

    def open(self, request, timeout):
        self.calls += 1
        assert request.full_url == URL
        start, stop = map(int, request.get_header('Range').removeprefix('bytes=').split('-'))
        response = io.BytesIO(self.data[start:stop + 1])
        response.status = 206
        response.headers = {'Content-Range': f'bytes {start}-{stop}/{len(self.data)}'}
        return response


class TestReleaseGate(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(dir='/root', prefix='release-test-'))
        self.directory = Path(directory)
        prod = self.directory / 'prod'
        cache = self.directory / 'cache'
        signers = self.directory / 'signers'
        installer = self.directory / 'installer.py'
        host_key = self.directory / 'host'
        self.signing_key = self.directory / 'signer'
        self.stamp = self.directory / 'ran'
        self.receipt = prod / 'downloads/weiban-release.txt'
        for path in (prod, prod / 'records', self.receipt.parent, cache):
            path.mkdir(mode=0o700)
        for path in (prod / 'ownership-claimed', prod / 'records/active'):
            path.touch()
        self.receipt.write_text(f'sourceCommit={OLD}\n')
        for key in (host_key, self.signing_key):
            subprocess.run(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key], check=True)
        host_pub = Path(str(host_key) + '.pub')
        signer_pub = Path(str(self.signing_key) + '.pub')
        signers.write_text(gate.PRINCIPAL + f' namespaces="{gate.NAMESPACE}" ' + signer_pub.read_text())
        fingerprint = subprocess.check_output(['/usr/bin/ssh-keygen', '-lf', host_pub, '-E', 'sha256'])
        self.sealed = b64(subprocess.check_output(['/usr/bin/age', '-R', host_pub], input=URL.encode()))
        self.program = f'''from pathlib import Path
import sys
package = Path(sys.argv[1]); assert not (package/'apply-release.py').exists()
assert (package/'images.tar').read_bytes() == b'synthetic-image'
with Path({str(self.stamp)!r}).open('a') as out:
    out.write('check\\n' if '--check' in sys.argv else 'apply\\n')
if '--check' not in sys.argv:
    Path({str(self.receipt)!r}).write_text('sourceCommit={NEW}\\n')
'''.encode()
        installer.write_bytes(self.program)
        self.enterContext(patch.multiple(gate, PROD=prod, CACHE=cache, SIGNERS=signers,
                                         INSTALLER=installer, HOST_KEY=host_key,
                                         FINGERPRINT=fingerprint.split()[1].decode('ascii')))

    def package(self, *, executable=None, migrations=False):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, 'w') as archive:
            archive.writestr('release.json', json.dumps({'commit': NEW, 'previous': OLD, 'migrations': migrations}))
            archive.writestr('images.tar', 'synthetic-image')
            archive.writestr('apply-release.py', self.program if executable is None else executable)
            archive.writestr('SHA256SUMS', 'fixture')
        return stream.getvalue()

    def cfg(self, archive, *, mode='check'):
        return {
            'mode': mode, 'commit': NEW, 'previous': OLD, 'zipSHA': digest(archive), 'zipSize': len(archive),
            'installerSHA': digest(self.program), 'sealed': self.sealed,
            'blockSize': gate.BLOCK_SIZE, 'blocks': [digest(archive)],
        }

    def sign(self, cfg):
        data = json.dumps(cfg).encode()
        signature = subprocess.check_output(['/usr/bin/ssh-keygen', '-q', '-Y', 'sign', '-f', self.signing_key,
                                             '-n', gate.NAMESPACE], input=data)
        return {'op': cfg['mode'], 'payload': b64(data), 'signature': b64(signature)}

    def test_signature_binds_exact_payload_and_operation(self):
        cfg = self.cfg(self.package())
        request = self.sign(cfg)
        self.assertEqual(gate.verify_request(request)['commit'], NEW)
        with self.assertRaisesRegex(gate.ReleaseError, 'signed release fields or mode'):
            gate.verify_request({**request, 'op': 'apply'})
        with self.assertRaisesRegex(gate.ReleaseError, 'verification command failed'):
            gate.verify_request({**request, 'payload': b64(json.dumps({**cfg, 'commit': 'c' * 40}).encode())})
        with self.assertRaisesRegex(gate.ReleaseError, 'signed release fields or mode'):
            gate.verify_request(self.sign({**cfg, 'installerPath': '/tmp/user-script'}))
        with self.assertRaisesRegex(gate.ReleaseError, 'Duplicate JSON key'):
            gate.parse_json(b'{"op":"status","op":"apply"}')

    def test_signed_check_and_apply_use_fixed_local_template_and_resume_download(self):
        archive = self.package()
        opener = ArchiveSource(archive)
        with patch.object(gate.urllib.request, 'build_opener', return_value=opener):
            gate.deploy(gate.verify_request(self.sign(self.cfg(archive))))
            self.assertEqual(gate.host_status(), OLD)
            gate.deploy(gate.verify_request(self.sign(self.cfg(archive, mode='apply'))))
        self.assertEqual(opener.calls, 1)
        self.assertEqual(gate.host_status(), NEW)
        self.assertEqual(self.stamp.read_text().splitlines(), ['check', 'check', 'apply'])
        self.assertFalse(list(gate.CACHE.glob('blocks-*')))

    def test_installer_replacement_and_migrations_are_refused_before_running_code(self):
        for archive in (self.package(executable=b'raise SystemExit(99)'), self.package(migrations=True)):
            cfg = gate.verify_request(self.sign(self.cfg(archive, mode='apply')))
            with patch.object(gate.urllib.request, 'build_opener', return_value=ArchiveSource(archive)):
                with self.assertRaisesRegex(gate.ReleaseError, 'trusted template|migration'):
                    gate.deploy(cfg)
        self.assertFalse(self.stamp.exists())
        self.assertEqual(gate.host_status(), OLD)

    def test_busy_or_stale_release_stops_before_accessing_the_archive(self):
        cfg = gate.verify_request(self.sign(self.cfg(self.package(), mode='apply')))
        with patch.object(gate, 'download_url') as download:
            with (gate.CACHE / 'gateway.lock').open('wb') as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                with self.assertRaisesRegex(gate.ReleaseError, 'Another release'):
                    gate.deploy(cfg)
            self.receipt.write_text(f"sourceCommit={'c' * 40}\n")
            with self.assertRaisesRegex(gate.ReleaseError, 'Unexpected current release'):
                gate.deploy(cfg)
            download.assert_not_called()
        self.assertFalse(self.stamp.exists())

    def test_status_is_read_only_one_json_line_and_other_hosts_fail(self):
        output = io.StringIO()
        with patch.object(gate, 'read_request', return_value={'op': 'status'}), \
                patch.object(gate.sys, 'argv', ['weiban-beijing-release']), contextlib.redirect_stdout(output):
            gate.main()
        self.assertEqual(json.loads(output.getvalue())['commit'], OLD)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertFalse(self.stamp.exists())
        with patch.object(gate, 'FINGERPRINT', 'wrong'):
            with self.assertRaisesRegex(gate.ReleaseError, 'Wrong production host'):
                gate.host_status()


if __name__ == '__main__':
    unittest.main()
