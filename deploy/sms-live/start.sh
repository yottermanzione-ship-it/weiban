#!/usr/bin/env bash
# First installation only. Receive an already checked application image, source and secrets.
set -euo pipefail
umask 077
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-f0-9]{40}$ ]]
root=/var/lib/weiban-beijing-prod
gateway=/opt/weiban-sms-live
channel=$root/app-secrets/phone
state=/var/lib/weiban-sms-live
image="weiban-bj-release/app:$1"
[[ "$(docker inspect -f '{{.Config.Image}}' weiban-bj-prod-app-1)" == "$image" ]]
[[ "$(docker inspect -f '{{.State.Health.Status}}' weiban-bj-prod-app-1)" == healthy ]]
[[ "$(cat "$root/downloads/weiban-release.txt")" == "sourceCommit=$1" ]]
[[ "$(cat "$gateway/commit")" == "$1" ]]
for directory in "$gateway" "$channel" "$channel/ipc" "$state" "$state/quota" "$state/sealed"; do
  [[ -d "$directory" && "$(realpath "$directory")" == "$directory" ]]
done
for file in "$state/sealed/cloud.json" "$channel/channel.json" "$state/quota/issued.json"; do
  [[ -f "$file" && "$(realpath "$file")" == "$file" && "$(stat -c '%u:%g:%a' "$file")" == 1000:1000:600 ]]
done
[[ "$(stat -c '%u:%g:%a' "$state")" == 0:0:700 ]]
[[ "$(stat -c '%u:%g:%a' "$channel/ipc")" == 1000:1000:700 ]]
[[ "$(stat -c '%u:%g:%a' "$state/quota")" == 1000:1000:700 ]]
! docker container inspect weiban-sms-live >/dev/null 2>&1 || exit 1
docker run -d --name weiban-sms-live --pull never --restart unless-stopped \
  --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --read-only \
  --memory 128m --memory-swap 128m --cpus 0.25 --pids-limit 60 \
  --log-driver local --log-opt max-size=1m --log-opt max-file=2 \
  --network bridge --ulimit core=0 \
  --mount "type=bind,src=$gateway,dst=/gateway,readonly" \
  --mount "type=bind,src=$state/sealed,dst=/sealed,readonly" \
  --mount "type=bind,src=$channel/ipc,dst=/ipc" \
  --mount "type=bind,src=$state/quota,dst=/quota" \
  --workdir /gateway/sms-live \
  --health-cmd 'node health.mjs' --health-interval 30s --health-timeout 5s --health-retries 3 --health-start-period 10s \
  --entrypoint /usr/bin/flock "$image" --nonblock --no-fork /quota/gateway.lock \
  /usr/local/bin/node --max-old-space-size=64 relay.mjs >/dev/null
for i in {1..25}; do
  [[ "$(docker inspect -f '{{.State.Health.Status}}' weiban-sms-live)" != healthy ]] || exit 0
  sleep 1
done
exit 1
