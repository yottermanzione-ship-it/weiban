"""Offline tests for the local release entry point."""

import hashlib
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import release


OLD = 'a' * 40
NEW = 'b' * 40


class TestReleaseClient(unittest.TestCase):
    def test_prepare_with_explicit_live_commit_needs_no_ssh_or_signing_key(self):
        options = SimpleNamespace(op='prepare', previous=OLD, commit=NEW, run=17, cache_dir=Path('cache'))
        receipt = {'sourceCommit': NEW}
        with patch.object(release.artifact, 'verify_release', return_value=receipt) as verify, \
                patch.object(release, 'ssh_request') as ssh:
            self.assertEqual(release.run(options), receipt)
        verify.assert_called_once_with(17, NEW, OLD, options.cache_dir)
        ssh.assert_not_called()

    def test_status_returns_before_package_verification_or_signing(self):
        options = SimpleNamespace(op='status', known_hosts=Path('known_hosts'))
        receipt = {'commit': OLD, 'ok': True, 'mode': 'status'}
        with patch.object(release.delivery, 'host_key', return_value='public-key'), \
                patch.object(release, 'ssh_request', return_value=receipt) as ssh, \
                patch.object(release.artifact, 'verify_release') as verify:
            self.assertEqual(release.run(options), receipt)
        ssh.assert_called_once_with(options, 'public-key', {'op': 'status'})
        verify.assert_not_called()

    def test_manifest_binding_covers_every_verified_package_block(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / 'bundle.zip'
            data = b'abcd' + b'ef'
            archive.write_bytes(data)
            receipt = {
                'zip': str(archive), 'zipSHA256': 'sha256:' + hashlib.sha256(data).hexdigest(),
                'sizeBytes': len(data), 'sourceCommit': NEW, 'previous': OLD, 'installerSHA': 'c' * 64,
            }
            with patch.object(release, 'BLOCK_SIZE', 4):
                payload = release.release_payload('check', receipt, 'sealed')
                self.assertEqual(payload['previous'], OLD)
                self.assertEqual(payload['mode'], 'check')
                self.assertEqual(payload['blocks'], [hashlib.sha256(data[:4]).hexdigest(),
                                                     hashlib.sha256(data[4:]).hexdigest()])
                archive.write_bytes(data + b'!')
                with self.assertRaisesRegex(RuntimeError, 'changed after verification'):
                    release.release_payload('check', receipt, 'sealed')

    def test_non_main_commit_is_rejected_before_workflow_or_download(self):
        with patch.object(release.artifact, 'api', return_value={'commit': {'sha': OLD}}) as api:
            with self.assertRaisesRegex(RuntimeError, 'current official main'):
                release.artifact.verify_release(17, NEW, OLD, Path('cache'))
        api.assert_called_once_with('branches/main')


if __name__ == '__main__':
    unittest.main()
