#!/usr/bin/env bash
# Roll forward inside the preview project only. Never reload the shared production ingress here.
set -euo pipefail
umask 077
cd /var/lib/weiban-stage
[[ "$(pwd -P)" == /var/lib/weiban-stage ]]
ref="${1:-}"
[[ "$ref" =~ ^[a-f0-9]{40}$ ]] || exit 21
exec 9>./stage.lock
flock -n 9 || exit 22
mountpoint -q data
[[ -d sealed && -f data/quota/issued.json && -d data/pg && -d data/media ]]
build="$PWD/data/releases/$ref"
[[ "$build" == "$(realpath "$build")" && -f "$build/preview.env" ]]
grep -Fxq "WB_BUILD=$ref" "$build/preview.env"
dc(){ docker compose --project-directory "$PWD" -p weiban-preprod --env-file "$build/preview.env" -f "$build/tools/compose.yaml" "$@"; }
sql(){ dc exec -T pg psql -XqAt -v ON_ERROR_STOP=1 -U wb_stage -d weiban_stage -c "$1"; }
run_app(){ dc run --no-deps -T --rm app node "dist/$1.js" "${@:2}"; }
dc config --quiet
[[ "$(df --output=avail -B1 /var/lib | tail -1)" -ge 8589934592 ]]
[[ "$(df --output=avail -B1 data | tail -1)" -ge 314572800 ]]
[[ "$(awk '/MemAvailable/ {print $2}' /proc/meminfo)" -gt 540000 ]]
dc up -d --wait --wait-timeout 100 pg
[[ "$(sql 'SELECT current_database()')" == weiban_stage ]]
dc stop edge app
# No other instance is ever dumped. Keep one previous verified preview rollback archive.
snapshot="$PWD/data/rollback/prev.dump"
dc exec -T pg pg_dump -U wb_stage -d weiban_stage -Fc > "$snapshot.new"
dc exec -T pg pg_restore -l < "$snapshot.new" >/dev/null
mv -f "$snapshot.new" "$snapshot"
echo "Preview backup verified"
if [[ "$(sql "SELECT to_regclass('public.schema_migrations') IS NULL")" == t ]]; then
  # First visit rehearses the running baseline on a blank, unrelated DB.
  runtime=$(sed -n 's/^WB_APP_IMAGE=//p' "$build/preview.env")
  [[ "$runtime" =~ ^weiban-bj-release/app:[a-f0-9]{40}$ ]]
  docker run --rm --pull never --memory 360m --memory-swap 360m --cpus .55 --pids-limit 140 \
    --network weiban-preprod_data --read-only --user 1000:1000 --cap-drop ALL \
    --security-opt no-new-privileges:true --mount "type=bind,source=$PWD/sealed/app,target=/run/sealed,readonly" \
    --env DATABASE_URL_FILE=/run/sealed/url --env PLATFORM_KEK_FILE=/run/sealed/kek \
    --env BILLING_PLATFORM_DAILY_CAP_MICROS=0 --env MEDIA_PUBLIC_BASE_URL=https://test.weiban.online \
    "$runtime" node dist/migrate.js up > data/rollback/baseline.log
  echo "Baseline migrated: $(sql 'SELECT count(*) FROM public.schema_migrations')"
  dc exec -T pg pg_dump -U wb_stage -d weiban_stage -Fc > "$snapshot.new"
  dc exec -T pg pg_restore -l < "$snapshot.new" >/dev/null
  mv -f "$snapshot.new" "$snapshot"
fi
run_app migrate up > data/rollback/migrate.log
run_app migrate status > data/rollback/status.log
if grep -q '未执行' data/rollback/status.log; then exit 23; fi
echo "Candidate migrated: $(sql 'SELECT count(*) FROM public.schema_migrations')"
if [[ "$(sql "SELECT count(*) FROM identity.users WHERE username='stage_seed' AND role='admin'")" == 0 ]]; then
  # An unreachable seed identity. No admin API is enabled at the preview edge.
  python3 -c 'import secrets;print(secrets.token_hex(24))' | run_app identity create-admin stage_seed > /dev/null
fi
run_app seed-presets --admin stage_seed > data/rollback/roles.log
dc up -d --wait --wait-timeout 175 sms gate app edge
printf '%s\n' "$ref" > candidate
echo "Test candidate running, pending access and feature checks"
