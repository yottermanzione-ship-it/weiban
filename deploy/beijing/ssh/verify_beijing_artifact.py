"""Verify the official workflow ZIP, release manifest, and Docker image records."""

import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tarfile
import tempfile
import zipfile

from artifact_transport import REPO


WORKFLOW = '.github/workflows/beijing-package.yml'
RELEASE_FILES = {'release.json', 'apply-release.py', 'SHA256SUMS', 'images.tar'}


def need(condition, message):
    if not condition:
        raise RuntimeError(message)


def github(page, **kwargs):
    return subprocess.run(
        ['gh', 'api', '--hostname', 'github.com', f'repos/{REPO}/{page}'],
        check=True,
        **kwargs,
    )


def api(page):
    return json.loads(github(page, stdout=subprocess.PIPE).stdout)


def hashfile(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def checksum(data):
    return hashlib.sha256(data).hexdigest()


def inspect_saved_images(stream, metadata):
    documents = {}
    image_manifest = []
    members = set()
    with tarfile.open(fileobj=stream, mode='r|') as archive:
        for member in archive:
            name = str(PurePosixPath(member.name))
            if not member.isfile():
                continue
            need(name not in members, 'Duplicate image archive member')
            members.add(name)
            if member.size > 2 * 1024**2 or not (name.endswith('.json') or name.startswith('blobs/sha256/')):
                continue
            with archive.extractfile(member) as item:
                contents = item.read()
            if name == 'manifest.json':
                image_manifest = json.loads(contents)
            if contents.startswith(b'{'):
                try:
                    document = json.loads(contents)
                except (ValueError, UnicodeDecodeError):
                    continue
                documents['sha256:' + checksum(contents)] = document

    need(len(image_manifest) >= 2, 'Missing Docker app and edge manifests')
    configurations = {}
    for image in image_manifest:
        config_id = PurePosixPath(image['Config']).name.removesuffix('.json')
        need(re.fullmatch('[a-f0-9]{64}', config_id), 'Invalid image configuration ID')
        need(all(str(PurePosixPath(layer)) in members for layer in image['Layers']), 'Missing image layer')
        digest = 'sha256:' + config_id
        config = documents.get(digest)
        if config and config.get('architecture') == 'amd64' and config.get('os') == 'linux':
            configurations[digest] = config

    def reachable(digest, depth=0):
        need(depth <= 6, 'Unexpected image index nesting')
        if digest in configurations:
            return {digest}
        description = documents.get(digest, {})
        references = [entry['digest'] for entry in description.get('manifests', [])]
        if 'config' in description:
            references.append(description['config']['digest'])
        return set().union(*(reachable(digest, depth + 1) for digest in references))

    results = {}
    for role in ('app', 'edge'):
        image_id = metadata[role]
        config_ids = reachable(image_id)
        need(len(config_ids) == 1, f'Unresolved {role} Linux image')
        config_id = next(iter(config_ids))
        config = configurations[config_id]['config']
        label = config.get('Labels', {}).get('org.opencontainers.image.revision')
        need(label == metadata['commit'], 'Image source label mismatch')
        if role == 'app':
            need(config.get('Cmd') == ['node', 'dist/main.js'] and config.get('WorkingDir') == '/app'
                 and config.get('User') == 'node', 'Unexpected application runtime')
        else:
            args = (config.get('Entrypoint') or []) + (config.get('Cmd') or [])
            need(args and PurePosixPath(args[0]).name == 'caddy' and 'run' in args
                 and '/etc/caddy/Caddyfile' in args, 'Unexpected edge runtime')
        results[role] = {'imageId': image_id, 'configId': config_id, 'target': 'linux/amd64'}
    return results


def require_main(commit):
    need(api('branches/main')['commit']['sha'] == commit,
         'Release source must be the current official main commit')


def verified_archive(path, artifact_id, size, digest):
    if not path.exists():
        need(size + 512 * 1024**2 < shutil.disk_usage(path.parent).free, 'Not enough verification workspace')
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.download-', delete=False) as download:
            temporary = Path(download.name)
            try:
                github(f'actions/artifacts/{artifact_id}/zip', stdout=download)
                download.flush()
                os.fsync(download.fileno())
                download.close()
                need(temporary.stat().st_size == size and 'sha256:' + hashfile(temporary) == digest,
                     'Provider ZIP digest mismatch')
                os.replace(temporary, path)
            finally:
                download.close()
                temporary.unlink(missing_ok=True)
    need(path.stat().st_size == size and 'sha256:' + hashfile(path) == digest,
         'Cached ZIP differs from GitHub Actions')


def verify_release(run_id, commit, previous, cache_dir):
    need(all(re.fullmatch('[a-f0-9]{40}', sha) for sha in (commit, previous)), 'Invalid commit')
    require_main(commit)
    run = api(f'actions/runs/{run_id}')
    need(
        run['status'] == 'completed' and run['conclusion'] == 'success'
        and run['head_sha'] == commit and run['head_branch'] == 'main'
        and run['event'] == 'workflow_dispatch' and run['path'] == WORKFLOW
        and run['head_repository']['full_name'] == REPO and run['repository']['full_name'] == REPO,
        'Wrong packaging run',
    )
    listing = api(f'actions/runs/{run_id}/artifacts')
    artifacts = listing['artifacts']
    need(listing['total_count'] == len(artifacts) == 1
         and artifacts[0]['name'] == 'beijing-release-' + commit and not artifacts[0]['expired'],
         'Unexpected artifact list')
    artifact = artifacts[0]
    artifact_id, size = artifact['id'], artifact['size_in_bytes']
    digest = artifact.get('digest') or ''
    need(re.fullmatch(r'sha256:[a-f0-9]{64}', digest), 'Missing GitHub artifact digest')
    need(type(artifact_id) is int and artifact_id > 0 and type(size) is int and 0 < size < 2**31,
         'Unexpected GitHub package ID or size')
    directory = cache_dir / commit
    directory.mkdir(parents=True, exist_ok=True)
    package_path = directory / 'beijing-release.zip'
    verified_archive(package_path, artifact_id, size, digest)

    with zipfile.ZipFile(package_path) as package:
        need(len(package.infolist()) == 4 and set(package.namelist()) == RELEASE_FILES,
             'Unexpected release file set')
        for name in RELEASE_FILES - {'images.tar'}:
            need(0 < package.getinfo(name).file_size <= 256 * 1024, 'Invalid metadata length')
        need(0 < package.getinfo('images.tar').file_size < 12 * 1024**3, 'Unexpected image archive size')
        manifest = package.read('release.json')
        installer = package.read('apply-release.py')
        source = api(f'contents/deploy/beijing/apply-release.py?ref={commit}')
        need(source['type'] == 'file' and source['encoding'] == 'base64', 'Could not read exact source installer')
        expected = base64.b64decode(''.join(source['content'].splitlines()), validate=True)
        need(installer == expected, 'Installer differs from exact source commit')
        sums = package.read('SHA256SUMS').decode().splitlines()
        expected_sums = {f'{checksum(manifest)}  release.json', f'{checksum(installer)}  apply-release.py'}
        need(len(sums) == 2 and set(sums) == expected_sums, 'Release file digest mismatch')
        metadata = json.loads(manifest)
        need(metadata['version'] == 1 and metadata['previous'] == previous
             and metadata['commit'] == commit and metadata['migrations'] is False,
             'Release source or migration chain mismatch')
        with package.open('images.tar') as images:
            need(hashlib.file_digest(images, 'sha256').hexdigest() == metadata['archiveSha256'],
                 'Docker save digest mismatch')
        with package.open('images.tar') as images:
            image_records = inspect_saved_images(images, metadata)
        (directory / 'release.json').write_bytes(manifest)

    return {
        'packageRun': run['html_url'], 'artifactId': artifact_id, 'zip': str(package_path),
        'zipSHA256': digest, 'sizeBytes': size, 'sourceCommit': commit, 'previous': previous,
        'databaseMigration': False, 'installerMatchesSource': True, 'installerSHA': checksum(installer),
        'images': image_records,
    }
