import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('./build-cache.sh', import.meta.url));
const source = resolve(dirname(script), '../..');
function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weiban-build-cache-test-'));
  assert.ok(root.startsWith(join(tmpdir(), 'weiban-build-cache-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const cache = join(root, 'cache');
  const dockerRoot = join(root, 'docker');
  for (const dir of [bin, cache, dockerRoot]) mkdirSync(dir);
  const config = join(root, 'cache.env');
  const log = join(root, 'calls');
  const state = join(root, 'builder.state');
  writeFileSync(state, overrides.FAKE_STATE ?? 'running');
  writeFileSync(log, '');
  writeFileSync(
    config,
    [
      'BUILDER=weiban-release',
      'CACHE_PATH=' + cache,
      'MAX_BYTES=4294967296',
      'LEGACY_MAX_BYTES=1073741824',
      'RESERVED_BYTES=536870912',
      'MIN_FREE_BYTES=12884901888',
      '',
    ].join('\n'),
  );
  const stubs = {
    docker: [
      '#!/bin/bash',
      'echo "$*" >> "$FAKE_LOG"',
      'case "$1 $2" in',
      ' "info --format") echo "$FAKE_DOCKER_ROOT";;',
      ' "volume inspect")',
      '   [[ $FAKE_VOLUME_MISSING != 1 ]] || exit 1',
      '   echo "local|none|bind|$FAKE_VOLUME_PATH|build-cache";;',
      ' "buildx inspect")',
      '   [[ " $* " != *" --format "* ]] || { echo "unknown flag: --format" >&2; exit 97; }',
      '   if [[ " $* " == *" --bootstrap "* ]]; then echo running >"$FAKE_STATE_FILE"; fi',
      '   printf "Name: weiban-release\\nDriver: %s\\nNodes:\\nName: %s\\n" "$FAKE_DRIVER" "$FAKE_NODE";;',
      ' "inspect --format") echo "fixture|start-1|$(cat "$FAKE_STATE_FILE")|$FAKE_OOM|$FAKE_MOUNT";;',
      ' "buildx history") [[ $FAKE_HISTORY_ERROR != 1 ]] || exit 1',
      '   if [[ $FAKE_ACTIVE == 1 ]] || [[ $FAKE_BECOMES_ACTIVE == 1 && -e $FAKE_PRUNED ]]; then echo Running; fi;;',
      ' "buildx stop") echo exited >"$FAKE_STATE_FILE";;',
      ' "buildx prune") touch "$FAKE_PRUNED";;',
      ' *) echo "unexpected docker command" >&2; exit 97;;',
      'esac',
    ].join('\n'),
    stat: '#!/bin/bash\nif [[ $FAKE_SAME_DISK == 1 || "${@: -1}" != "$FAKE_CACHE_PATH" ]]; then echo 1; else echo 2; fi\n',
    df: '#!/bin/bash\nprintf "Avail\\n%s\\n" "$FAKE_AVAIL"\n',
    flock: '#!/bin/bash\n[[ $FAKE_BUSY != 1 ]]\n',
    id: '#!/bin/bash\necho 0\n',
    systemctl:
      '#!/bin/bash\ncase "$*" in show*weiban-backup.service*) echo "$FAKE_BACKUP_STATE";; *weiban-backup.service*) [[ $FAKE_BACKUP_STATE == active ]];; *) [[ $FAKE_DOCKER_INACTIVE != 1 ]];; esac\n',
  };
  for (const [name, text] of Object.entries(stubs))
    writeFileSync(join(bin, name), text, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: bin + ':' + process.env.PATH,
    WEIBAN_BUILD_CACHE_CONFIG: config,
    RELEASE_LOCK_FILE: join(root, 'release.lock'),
    WEIBAN_RELEASE_LOCK_HELD: '0',
    FAKE_LOG: log,
    FAKE_DOCKER_ROOT: dockerRoot,
    FAKE_CACHE_PATH: cache,
    FAKE_VOLUME_PATH: cache,
    FAKE_VOLUME_MISSING: '0',
    FAKE_SAME_DISK: '0',
    FAKE_AVAIL: '30000000000',
    FAKE_STATE_FILE: state,
    FAKE_PRUNED: join(root, 'pruned'),
    FAKE_OOM: 'false',
    FAKE_MOUNT: 'buildx_buildkit_weiban-release0_state',
    FAKE_NODE: 'weiban-release0',
    FAKE_DRIVER: 'docker-container',
    FAKE_BUSY: '0',
    FAKE_DOCKER_INACTIVE: '0',
    FAKE_BACKUP_STATE: 'inactive',
    ...overrides,
  };
  return {
    root,
    cache,
    config,
    env,
    run: (...args) => spawnSync('bash', [script, ...args], { encoding: 'utf8', env }),
    calls: () => readFileSync(log, 'utf8'),
  };
}
test('capacity pruning covers both builders without deleting images, volumes or restarting services', (t) => {
  const f = fixture(t);
  const r = f.run('prune');
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    f.calls(),
    /buildx prune --builder weiban-release --all --force --reserved-space 536870912 --max-used-space 4294967296 --min-free-space 12884901888/,
  );
  assert.match(
    f.calls(),
    /buildx prune --builder default --all --force --reserved-space 0 --max-used-space 1073741824/,
  );
  assert.doesNotMatch(f.calls(), /(?:image|volume|container) (?:rm|prune)|compose|restart/);
  assert.doesNotMatch(f.calls(), /until=/, 'a young but oversized cache must be reclaimable');
});
test('a busy release lock leaves cache alone', (t) => {
  const f = fixture(t, { FAKE_BUSY: '1' });
  const r = f.run('prune');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.calls(), '');
});
test('same filesystem and an incorrectly bound volume fail before pruning', (t) => {
  for (const overrides of [{ FAKE_SAME_DISK: '1' }, { FAKE_VOLUME_PATH: '/unrelated-volume' }]) {
    const f = fixture(t, overrides);
    const r = f.run('prune');
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(f.calls(), /buildx prune/);
  }
});
test('maintenance does not contact Docker or reactivate it while intentionally stopped', (t) => {
  const f = fixture(t, { FAKE_DOCKER_INACTIVE: '1' });
  const r = f.run('prune');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not active; skipped/);
  assert.equal(f.calls(), '');
});
test('unknown, paused, failed or incorrectly mounted builders fail before maintenance', (t) => {
  for (const overrides of [
    { FAKE_VOLUME_MISSING: '1' },
    { FAKE_STATE: 'paused' },
    { FAKE_STATE: 'dead' },
    { FAKE_OOM: 'true' },
    { FAKE_MOUNT: 'other' },
    { FAKE_NODE: 'unrelated-node' },
  ]) {
    const f = fixture(t, overrides);
    const r = f.run('prune');
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(f.calls(), /buildx (prune|stop)|--bootstrap/);
  }
});
test('an unexpected builder driver is rejected using the supported inspect output', (t) => {
  const f = fixture(t, { FAKE_DRIVER: 'docker' });
  const r = f.run('prune');
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(f.calls(), /buildx prune/);
});
test('a clean parked builder passes release preflight; ordinary checks and timers do not wake it', (t) => {
  const f = fixture(t);
  for (const mode of ['prune', 'check', 'builder', 'status', 'dry-run', 'prune']) {
    const r = f.run(mode);
    assert.equal(r.status, 0, r.stderr);
    if (mode === 'status') assert.match(r.stdout, /state=stopped/);
    if (mode === 'builder') assert.equal(r.stdout.trim(), 'weiban-release');
  }
  assert.equal((f.calls().match(/buildx stop weiban-release/g) ?? []).length, 1);
  assert.equal((f.calls().match(/buildx prune --builder weiban-release/g) ?? []).length, 1);
  assert.equal((f.calls().match(/buildx prune --builder default/g) ?? []).length, 2);
  assert.doesNotMatch(f.calls(), /--bootstrap/);
});
test('parking without GC preserves data and the next timer wakes exactly once to bound the cache', (t) => {
  const f = fixture(t);
  assert.equal(f.run('park').status, 0);
  assert.doesNotMatch(f.calls(), /buildx prune|volume (rm|prune)|container rm/);
  assert.equal(f.run('prune').status, 0);
  assert.equal(f.run('prune').status, 0);
  assert.equal((f.calls().match(/--bootstrap/g) ?? []).length, 1);
  assert.equal((f.calls().match(/buildx stop weiban-release/g) ?? []).length, 2);
});
test('disk pressure wakes an already cleaned cache for capacity maintenance', (t) => {
  const f = fixture(t);
  assert.equal(f.run('prune').status, 0);
  f.env.FAKE_AVAIL = '10000000000';
  assert.equal(f.run('prune').status, 0);
  assert.match(f.calls(), /--bootstrap/);
  assert.equal((f.calls().match(/buildx stop weiban-release/g) ?? []).length, 2);
});
test('active, newly started or unverifiable builds are never stopped', (t) => {
  for (const vars of [
    { FAKE_ACTIVE: '1' },
    { FAKE_BECOMES_ACTIVE: '1' },
    { FAKE_HISTORY_ERROR: '1' },
  ]) {
    const f = fixture(t, vars);
    const r = f.run('prune');
    assert.equal(r.status, vars.FAKE_HISTORY_ERROR ? 1 : 0, r.stderr);
    assert.doesNotMatch(f.calls(), /buildx stop/);
  }
  const busy = fixture(t, { FAKE_BUSY: '1' });
  assert.equal(busy.run('park').status, 0);
  assert.equal(busy.calls(), '');
});
test('maintenance defers cache I/O while the production backup is running', (t) => {
  for (const state of ['activating', 'active', 'deactivating', 'reloading', '']) {
    const f = fixture(t, { FAKE_BACKUP_STATE: state });
    const r = f.run('prune');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /backup.*skipped/);
    assert.equal(f.calls(), '', state);
  }
});
test('insufficient build filesystem space blocks builds, not running services', (t) => {
  const f = fixture(t, { FAKE_AVAIL: '1000000000' });
  const r = f.run('check');
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(f.calls(), /prune|stop|restart/);
});
test('dry run checks identity and prints limits without removing cache', (t) => {
  const f = fixture(t);
  const r = f.run('dry-run');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /max=4294967296/);
  assert.doesNotMatch(f.calls(), /buildx prune/);
});
test('invalid settings and redirected cache paths fail closed', (t) => {
  const f = fixture(t);
  writeFileSync(
    f.config,
    readFileSync(f.config, 'utf8').replace('MAX_BYTES=4294967296', 'MAX_BYTES=oops'),
  );
  assert.notEqual(f.run('prune').status, 0);
  assert.equal(f.calls(), '');
  writeFileSync(
    f.config,
    readFileSync(f.config, 'utf8').replace('MAX_BYTES=oops', 'MAX_BYTES=4294967296'),
  );
  const linked = join(f.root, 'linked');
  symlinkSync(f.cache, linked);
  writeFileSync(
    f.config,
    readFileSync(f.config, 'utf8').replace('CACHE_PATH=' + f.cache, 'CACHE_PATH=' + linked),
  );
  assert.notEqual(f.run('prune').status, 0);
  assert.doesNotMatch(f.calls(), /buildx prune/);
});
test('installer refuses an existing unrelated volume before changing builder or services', (t) => {
  const f = fixture(t, { FAKE_VOLUME_PATH: '/unrelated-volume' });
  const r = f.run('install', source, 'a'.repeat(40));
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(f.calls(), /volume create|buildx create|buildx prune/);
});
test('builder GC has an all-cache capacity rule independent of the age rule', (t) => {
  const f = fixture(t);
  const r = f.run('render-config');
  assert.equal(r.status, 0, r.stderr);
  const all = r.stdout.split('[[worker.oci.gcpolicy]]')[2];
  assert.match(all, /all = true/);
  assert.match(all, /maxUsedSpace = 4294967296/);
  assert.match(all, /minFreeSpace = 12884901888/);
  assert.doesNotMatch(all, /keepDuration/);
});
