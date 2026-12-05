"""Reuse the checked console transport's official redirect and recipient sealing."""

import base64
import hashlib
import subprocess
import urllib.error
import urllib.parse
import urllib.request

REPO = 'yottermanzione-ship-it/weiban'
HOST = '152.136.111.51'
FINGERPRINT = 'SHA256:BGkARWwwCkp02xR9jnMLL67xYn7SYnVqVwiQ5XMZp9Y'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def official_redirect(artifact_id):
    token = subprocess.check_output(
        ['gh', 'auth', 'token', '--hostname', 'github.com'], stderr=subprocess.DEVNULL,
    ).decode().strip()
    request = urllib.request.Request(
        f'https://api.github.com/repos/{REPO}/actions/artifacts/{artifact_id}/zip',
        headers={
            'Authorization': 'Bearer ' + token,
            'User-Agent': 'weiban-release-operator',
            'Accept': 'application/vnd.github+json',
            'Cache-Control': 'no-cache',
        },
    )
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(request, timeout=25):
            raise RuntimeError('Expected a signed GitHub artifact redirect')
    except urllib.error.HTTPError as error:
        if error.code not in (302, 307):
            raise RuntimeError(f'Official artifact redirect failed (HTTP {error.code})') from None
        url = error.headers.get('location', '')
        parsed = urllib.parse.urlsplit(url)
        storage = parsed.hostname or ''
        approved = storage.endswith(('.blob.core.windows.net', '.githubusercontent.com',
                                     '.actions.githubusercontent.com'))
        if (
            parsed.scheme != 'https' or parsed.port not in (None, 443)
            or parsed.username is not None or parsed.password is not None or not approved
            or parsed.fragment or any(ord(char) <= 32 or ord(char) == 127 for char in url)
        ):
            raise RuntimeError('Unexpected GitHub artifact storage URL') from None
        return url


def host_key(known_hosts):
    records = [line.split() for line in known_hosts.read_text(encoding='ascii').splitlines()
               if line.strip() and not line.lstrip().startswith('#')]
    if len(records) != 1 or len(records[0]) < 3 or records[0][:2] != [HOST, 'ssh-ed25519']:
        raise RuntimeError('Expected an exact Ed25519 entry in the dedicated Beijing known_hosts file')
    algorithm, blob = records[0][1:3]
    digest = hashlib.sha256(base64.b64decode(blob, validate=True)).digest()
    actual = 'SHA256:' + base64.b64encode(digest).decode().rstrip('=')
    if actual != FINGERPRINT:
        raise RuntimeError('Beijing host key differs from the verified key')
    return f'{algorithm} {blob}'


def seal(url, public_key, age_program):
    encrypted = subprocess.check_output(
        [str(age_program), '-r', public_key], input=url.encode(), stderr=subprocess.DEVNULL,
    )
    return base64.b64encode(encrypted).decode()
