"""Prepare and submit a verified Weiban Beijing production release over SSH."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


import artifact_transport as delivery
import verify_beijing_artifact as artifact

SSH_DIR = Path.home() / '.ssh'
CACHE_DIR = Path.home() / '.cache' / 'weiban-beijing-release'
SIGN_NAMESPACE = 'weiban-beijing-release-v1'
BLOCK_SIZE = 16 * 1024**2


def commit_sha(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{40}', value):
        raise argparse.ArgumentTypeError('Use the full 40-character source commit SHA')
    return value


def run_number(value):
    if not re.fullmatch(r'[1-9][0-9]*', value):
        raise argparse.ArgumentTypeError('Use the numeric GitHub Actions run ID')
    return int(value)


def json_bytes(document):
    return json.dumps(document, separators=(',', ':')).encode('utf-8')


def ssh_request(options, public_key, request):
    if not options.ssh_key.is_file():
        raise RuntimeError('The Beijing deployment SSH key is missing')
    with tempfile.TemporaryDirectory(prefix='weiban-bj-host-') as temp:
        pin = Path(temp) / 'known_hosts'
        pin.write_text(f'{delivery.HOST} {public_key}\n', encoding='ascii')
        command = [
            'ssh', '-T', '-F', 'none', '-p', '22', '-i', str(options.ssh_key),
            '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
            '-o', 'PreferredAuthentications=publickey', '-o', 'ClearAllForwardings=yes',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
            '-o', 'HostKeyAlgorithms=ssh-ed25519',
            '-o', f'UserKnownHostsFile="{pin.as_posix()}"',
            '-o', f'GlobalKnownHostsFile={os.devnull}',
            '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=3', f'wb-release@{delivery.HOST}',
        ]
        result = subprocess.run(command, input=json_bytes(request) + b'\n', stdout=subprocess.PIPE)

    try:
        response = json.loads(result.stdout)
    except (ValueError, UnicodeError):
        raise RuntimeError('Beijing SSH returned no valid release receipt') from None
    if not isinstance(response, dict) or result.returncode or response.get('ok') is not True:
        reason = response.get('error') if isinstance(response, dict) else None
        raise RuntimeError(f'Beijing refused the request ({reason or result.returncode})')
    if response.get('mode') != request['op'] or response.get('fingerprint') != delivery.FINGERPRINT:
        raise RuntimeError('Beijing release receipt did not match this request or host')
    commit_sha(response.get('commit'))
    return response


def release_payload(mode, receipt, sealed):
    blocks = []
    archive_digest = hashlib.sha256()
    with Path(receipt['zip']).open('rb') as reader:
        while block := reader.read(BLOCK_SIZE):
            blocks.append(hashlib.sha256(block).hexdigest())
            archive_digest.update(block)
    digest = receipt['zipSHA256'].removeprefix('sha256:')
    if archive_digest.hexdigest() != digest:
        raise RuntimeError('The offline archive changed after verification')
    return {
        'mode': mode,
        'commit': receipt['sourceCommit'],
        'previous': receipt['previous'],
        'zipSHA': digest,
        'zipSize': receipt['sizeBytes'],
        'installerSHA': receipt['installerSHA'],
        'sealed': sealed,
        'blockSize': BLOCK_SIZE,
        'blocks': blocks,
    }


def sign_payload(payload, signing_key):
    encoded = json_bytes(payload)
    with tempfile.TemporaryDirectory(prefix='weiban-bj-sign-') as temp:
        source = Path(temp) / 'intent.json'
        source.write_bytes(encoded)
        env = os.environ.copy()
        env['SSH_ASKPASS_REQUIRE'] = 'never'
        process = subprocess.run(
            ['ssh-keygen', '-Y', 'sign', '-f', str(signing_key), '-n', SIGN_NAMESPACE, str(source)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, timeout=30,
        )
        if process.returncode:
            raise RuntimeError('The independent release key could not sign this intent')
        signature = source.with_suffix('.json.sig').read_bytes()
    return {
        'op': payload['mode'],
        'payload': base64.b64encode(encoded).decode('ascii'),
        'signature': base64.b64encode(signature).decode('ascii'),
    }


def parse_options():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--known-hosts', type=Path, default=SSH_DIR / 'weiban_beijing_verified_hosts')
    parser.add_argument('--ssh-key', type=Path, default=SSH_DIR / 'weiban_bj_release_ed25519')
    parser.add_argument('--signing-key', type=Path, default=SSH_DIR / 'weiban_bj_release_sign_ed25519')
    age = shutil.which('age')
    parser.add_argument('--age', type=Path, default=Path(age) if age else None)
    parser.add_argument('--cache-dir', type=Path, default=CACHE_DIR)
    operations = parser.add_subparsers(dest='op', required=True)
    operations.add_parser('status', help='Read the live Beijing release without signing')
    for op, help_text in (
        ('prepare', 'Download and verify the official package on this computer'),
        ('check', 'Verify the package locally and ask Beijing to run the installer checks'),
        ('apply', 'Verify the package locally and ask Beijing to deploy it'),
    ):
        subparser = operations.add_parser(op, help=help_text)
        subparser.add_argument('--run', type=run_number, required=True)
        subparser.add_argument('--commit', type=commit_sha, required=True)
        subparser.add_argument('--previous', type=commit_sha,
                               help='Package predecessor; otherwise query the live Beijing release')
    return parser.parse_args()


def run(options):
    if options.op == 'prepare' and options.previous:
        return artifact.verify_release(options.run, options.commit, options.previous, options.cache_dir)

    public_key = delivery.host_key(options.known_hosts)
    current = ssh_request(options, public_key, {'op': 'status'})
    if options.op == 'status':
        return current

    active = current['commit']
    previous = options.previous or active
    if active not in (previous, options.commit):
        raise RuntimeError('The Beijing live release differs from the specified package predecessor')
    if active == options.commit and not options.previous:
        raise RuntimeError('The target is already live. Supply its package predecessor to check it again')

    if options.op != 'prepare':
        if not options.signing_key.is_file() or options.signing_key.samefile(options.ssh_key):
            raise RuntimeError('An independent release signing key is required')
        if options.age is None or not options.age.is_file():
            raise RuntimeError('Install age on PATH or supply its executable with --age')
    print('Verifying the official Beijing package locally', file=sys.stderr, flush=True)
    receipt = artifact.verify_release(options.run, options.commit, previous, options.cache_dir)
    if options.op == 'prepare':
        return receipt

    payload = release_payload(options.op, receipt, sealed='')
    artifact.require_main(options.commit)
    url = delivery.official_redirect(receipt['artifactId'])
    payload['sealed'] = delivery.seal(url, public_key, options.age)
    response = ssh_request(options, public_key, sign_payload(payload, options.signing_key))
    if response['commit'] != options.commit:
        raise RuntimeError('Beijing acknowledged a different release commit')
    return response


if __name__ == '__main__':
    try:
        print(json.dumps(run(parse_options()), ensure_ascii=False))
    except (RuntimeError, argparse.ArgumentTypeError) as error:
        sys.exit(str(error))
    except Exception as error:
        # URLs from a failed request can contain temporary credentials.
        sys.exit(f'Release operation stopped ({type(error).__name__})')
