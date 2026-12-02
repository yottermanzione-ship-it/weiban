#!/usr/bin/env bash
# Dedicated build cache uses a capacity-selected filesystem; never relocate live volumes.
set -euo pipefail
export LC_ALL=C
config=${WEIBAN_BUILD_CACHE_CONFIG:-/srv/weiban/ops-state/build-cache.env}
lock=${RELEASE_LOCK_FILE:-/run/lock/weiban-release.lock}
builder=weiban-release
cache_path=/var/lib/weiban-build-cache
max_bytes=4294967296
legacy_bytes=1073741824
reserve_bytes=536870912
free_bytes=12884901888
buildkit_image=moby/buildkit@sha256:c5f8862f52499773af85bc07695b2379ef08e8002352b0df2c4864c91d78dabe
configured=0
die() { echo "Build cache: $*" >&2; exit 1; }
value() { sed -n "s/^$1=//p" "$config" | tail -n 1; }
if [[ -f $config ]]; then
  configured=1
  builder=$(value BUILDER)
  cache_path=$(value CACHE_PATH)
  max_bytes=$(value MAX_BYTES)
  legacy_bytes=$(value LEGACY_MAX_BYTES)
  reserve_bytes=$(value RESERVED_BYTES)
  free_bytes=$(value MIN_FREE_BYTES)
fi
[[ $builder =~ ^weiban-[a-z0-9-]+$ ]] || die 'invalid builder name'
[[ $cache_path =~ ^/[A-Za-z0-9_/-]+$ && $cache_path != / && $cache_path != */../* &&
  $cache_path != */.. && $cache_path != /srv/weiban && $cache_path != /var/lib ]] || die 'invalid cache path'
for number in "$max_bytes" "$legacy_bytes" "$reserve_bytes" "$free_bytes"; do
  [[ $number =~ ^[1-9][0-9]*$ ]] || die 'invalid capacity setting'
done
((reserve_bytes < max_bytes && free_bytes >= max_bytes)) || die 'invalid capacity relationship'
volume=buildx_buildkit_${builder}0_state
container=buildx_buildkit_${builder}0
builder_state=
clean_stamp=$config.parked-after-gc
cache_generation=

take_lock() {
  [[ ${WEIBAN_RELEASE_LOCK_HELD:-0} != 1 ]] || return 0
  mkdir -p -- "$(dirname -- "$lock")"
  exec 8>"$lock"
  if ! flock -n 8; then
    echo 'Build cache: release/maintenance is running; skipped'
    exit 0
  fi
}
volume_check() {
  local actual expected
  actual=$(docker volume inspect --format '{{.Driver}}|{{index .Options "type"}}|{{index .Options "o"}}|{{index .Options "device"}}|{{index .Labels "app.weiban.purpose"}}' "$volume") ||
    die 'dedicated cache volume is missing'
  expected="local|none|bind|$cache_path|build-cache"
  [[ $actual == "$expected" ]] || die 'cache volume identity/location mismatch'
}
location_check() {
  local docker_root
  [[ -d $cache_path && ! -L $cache_path && $(readlink -f -- "$cache_path") == "$cache_path" ]] ||
    die 'cache location missing or redirected'
  docker_root=$(docker info --format '{{.DockerRootDir}}')
  [[ -d $docker_root ]] || die 'cannot locate image storage'
  [[ $(stat -c %d -- "$cache_path") != "$(stat -c %d -- "$docker_root")" ]] ||
    die 'cache would still use the same filesystem as image storage'
}
check_builder() {
  local actual builder_info driver nodes id started state oom mounted
  ((configured)) || die 'dedicated build cache is not configured'
  location_check
  volume_check
  builder_info=$(docker buildx inspect "$builder") || die 'dedicated builder is missing'
  driver=$(sed -n 's/^Driver:[[:space:]]*//p' <<<"$builder_info")
  [[ $driver == docker-container ]] ||
    die 'unexpected builder driver'
  nodes=$(awk '/^Nodes:/{nodes=1;next} nodes && /^Name:/{print $2}' <<<"$builder_info")
  [[ $nodes == "${builder}0" ]] || die 'unexpected builder nodes'
  actual=$(docker inspect --format '{{.Id}}|{{.State.StartedAt}}|{{.State.Status}}|{{.State.OOMKilled}}|{{range .Mounts}}{{if eq .Destination "/var/lib/buildkit"}}{{.Name}}{{end}}{{end}}' "$container")
  IFS='|' read -r id started state oom mounted <<<"$actual"
  [[ -n $id && -n $started ]] || die 'missing builder identity'
  case "$state|$oom|$mounted" in
    "running|false|$volume") builder_state=running ;;
    "exited|false|$volume") builder_state=stopped ;;
    *) die 'builder state or storage is incorrect' ;;
  esac
  cache_generation="$id|$started|$max_bytes|$reserve_bytes|$free_bytes"
}
available_bytes() {
  local available
  available=$(df -B1 --output=avail -- "$cache_path" | tail -n 1 | tr -dc '0-9')
  [[ $available =~ ^[0-9]+$ ]] || die 'cannot read build filesystem capacity'
  printf '%s\n' "$available"
}
check_free() {
  local available
  available=$(available_bytes)
  ((available >= free_bytes)) || die "build filesystem has $available bytes free; requires $free_bytes"
}
# Manual builds can also use this builder. An unavailable activity signal must never stop it.
builder_idle() {
  local active
  active=$(docker buildx history ls --builder "$builder" --filter status=running --format '{{.Status}}') ||
    die 'cannot verify build activity; leaving the builder running'
  [[ -z $active ]]
}
park_builder() {
  [[ $builder_state == running ]] || return 0
  if ! builder_idle; then
    echo 'Build cache: build in progress; leaving builder running'
    return 0
  fi
  # A failed or --no-prune release still releases memory. Let the next timer
  # perform its usual capacity maintenance before considering this cache clean.
  [[ ${1:-} == after-gc ]] || rm -f -- "$clean_stamp"
  docker buildx stop "$builder"
  if [[ ${1:-} == after-gc ]]; then
    printf '%s\n' "$cache_generation" >"$clean_stamp"
  fi
  echo 'Build cache: stopped the idle builder; its cache volume is retained'
}
render_config() {
  cat <<EOF
root = "/var/lib/buildkit"
insecure-entitlements = []
[worker.oci]
  enabled = true
  gc = true
  max-parallelism = 2
[[worker.oci.gcpolicy]]
  filters = ["type==source.local", "type==exec.cachemount", "type==source.git.checkout"]
  keepDuration = "24h"
  reservedSpace = $reserve_bytes
  maxUsedSpace = $max_bytes
  minFreeSpace = $free_bytes
[[worker.oci.gcpolicy]]
  all = true
  reservedSpace = $reserve_bytes
  maxUsedSpace = $max_bytes
  minFreeSpace = $free_bytes
[worker.containerd]
  enabled = false
[history]
  maxAge = 86400
  maxEntries = 20
EOF
}
prune_cache() {
  local dry=${1:-0} backup_state available
  ((configured)) || return 0
  if command -v systemctl >/dev/null; then
    if ! systemctl is-active --quiet docker.service; then
      echo 'Build cache: Docker is not active; skipped without activating it'
      return 0
    fi
    backup_state=$(systemctl show --property=ActiveState --value weiban-backup.service) || backup_state=unknown
    case $backup_state in
      inactive | failed) ;;
      *) echo 'Build cache: backup is not idle; skipped to avoid competing for disk I/O'; return 0 ;;
    esac
  fi
  check_builder
  local args=(--all --force --reserved-space "$reserve_bytes" --max-used-space "$max_bytes" --min-free-space "$free_bytes")
  if ((dry)); then
    printf '[dry-run] dedicated cache: builder=%s state=%s max=%s reserve=%s free=%s; a running idle builder is stopped after pruning\n' "$builder" "$builder_state" "$max_bytes" "$reserve_bytes" "$free_bytes"
    printf '[dry-run] legacy cache: builder=default max=%s; running/rollback images are not deleted\n' "$legacy_bytes"
    return 0
  fi
  if [[ $builder_state == stopped ]]; then
    available=$(available_bytes)
    if [[ ! -f $clean_stamp ]] || [[ $(cat -- "$clean_stamp") != "$cache_generation" ]] || ((available < free_bytes)); then
      # The cache volume also shares its filesystem with backups. GC may still be
      # needed when another writer consumed space while the builder was stopped.
      docker buildx inspect --bootstrap "$builder" >/dev/null
      check_builder
      [[ $builder_state == running ]] || die 'could not wake the dedicated builder for capacity maintenance'
    fi
  fi
  if [[ $builder_state == running ]]; then
    if ! builder_idle; then
      echo 'Build cache: build in progress; skipping maintenance'
      return 0
    fi
    docker buildx prune --builder "$builder" "${args[@]}"
    park_builder after-gc
  fi
  docker buildx prune --builder default --all --force --reserved-space 0 --max-used-space "$legacy_bytes"
}
install_builder() {
  local source_root=${1:?source root required} commit=${2:?commit required} tmp toml
  [[ $(id -u) == 0 && $commit =~ ^[0-9a-f]{40}$ ]] || die 'root and full commit required'
  [[ -f $source_root/deploy/hk/install-ops-runtime.sh ]] || die 'release source incomplete'
  take_lock
  if [[ ! -d $cache_path ]]; then
    mkdir -m 0700 -- "$cache_path"
  fi
  location_check
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    volume_check
  else
    [[ -z $(find "$cache_path" -mindepth 1 -maxdepth 1 -print -quit) ]] ||
      die 'refusing to claim a nonempty unmanaged directory'
    docker volume create --driver local --label app.weiban.purpose=build-cache \
      --opt type=none --opt o=bind --opt "device=$cache_path" "$volume" >/dev/null
  fi
  check_free
  mkdir -p -- "$(dirname -- "$config")"
  toml="$(dirname -- "$config")/buildkitd.toml"
  tmp=$(mktemp "$toml.XXXXXX")
  render_config >"$tmp"
  if docker buildx inspect "$builder" >/dev/null 2>&1; then
    [[ -f $toml ]] && cmp -s -- "$tmp" "$toml" ||
      { rm -f -- "$tmp"; die 'existing builder configuration differs; schedule builder-only replacement'; }
    rm -f -- "$tmp"
  else
    install -m 0644 -- "$tmp" "$toml"
    rm -f -- "$tmp"
    docker buildx create --name "$builder" --node "${builder}0" --driver docker-container \
      --driver-opt "image=$buildkit_image" --driver-opt default-load=true \
      --driver-opt memory=4g --driver-opt memory-swap=4g \
      --driver-opt cpu-period=100000 --driver-opt cpu-quota=200000 \
      --driver-opt cpu-shares=256 --buildkitd-flags '--debug=false' \
      --buildkitd-config "$toml" --bootstrap >/dev/null
  fi
  tmp=$(mktemp "$config.XXXXXX")
  printf 'BUILDER=%s\nCACHE_PATH=%s\nMAX_BYTES=%s\nLEGACY_MAX_BYTES=%s\nRESERVED_BYTES=%s\nMIN_FREE_BYTES=%s\n' \
    "$builder" "$cache_path" "$max_bytes" "$legacy_bytes" "$reserve_bytes" "$free_bytes" >"$tmp"
  chmod 0644 "$tmp"
  mv -f -- "$tmp" "$config"
  configured=1
  check_builder
  bash "$source_root/deploy/hk/install-ops-runtime.sh" "$source_root" "$commit"
  install -m 0644 -- "$source_root/deploy/hk/weiban-build-cache.service" /etc/systemd/system/weiban-build-cache.service
  install -m 0644 -- "$source_root/deploy/hk/weiban-build-cache.timer" /etc/systemd/system/weiban-build-cache.timer
  systemctl daemon-reload
  systemctl enable --now weiban-build-cache.timer
  docker buildx use "$builder"
  echo "Dedicated build cache ready: $builder at $cache_path (max $max_bytes bytes)"
}
case ${1:-status} in
  install) shift; install_builder "$@" ;;
  builder) check_builder; printf '%s\n' "$builder" ;;
  check) check_builder; check_free ;;
  park) take_lock; check_builder; park_builder ;;
  prune) take_lock; prune_cache 0 ;;
  dry-run) prune_cache 1 ;;
  render-config) render_config ;;
  status)
    check_builder
    printf 'builder=%s\nstate=%s\ncache_path=%s\nmax_bytes=%s\nlegacy_max_bytes=%s\n' "$builder" "$builder_state" "$cache_path" "$max_bytes" "$legacy_bytes"
    df -h -- "$cache_path" /srv/weiban
    ;;
  *) die 'usage: build-cache.sh install SOURCE COMMIT | builder | check | park | prune | dry-run | status' ;;
esac
