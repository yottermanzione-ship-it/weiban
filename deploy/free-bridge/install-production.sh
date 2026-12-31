#!/usr/bin/env bash
# Product promotion only. Never used by the administrative or preview release.
set -euo pipefail
umask 077
[[ $EUID == 0 ]]
[[ ${1:-} =~ ^[a-f0-9]{40}$ && $# == 1 ]]
[[ "$(docker inspect -f '{{.Config.Image}}' weiban-bj-prod-app-1)" == "weiban-bj-release/app:$1" ]]
[[ "$(cat /var/lib/weiban-beijing-prod/downloads/weiban-release.txt)" == "sourceCommit=$1" ]]
base=/var/lib/weiban-beijing-prod
[[ "$(realpath "$base/app-secrets")" == "$base/app-secrets" ]]
[[ "$(stat -c %u:%a "$base")" == 0:700 && "$(stat -c %u:%a "$base/app-secrets")" == 0:755 ]]
[[ "$(docker inspect -f '{{.State.Health.Status}}' weiban-bj-prod-app-1)" == healthy ]]
[[ "$(docker exec weiban-bj-prod-app-1 id -u)" == 1000 ]]
[[ -f relay.py && -f weiban-free-production.socket && -f weiban-free-production.service ]]
app=/opt/weiban-free-production
keys=/etc/weiban-free-production
client="$base/app-secrets/free-chat"
unit=/etc/systemd/system/weiban-free-production
[[ ! -L "$app" && ! -L "$keys" && ! -L "$client" ]]
[[ ! -e "$app" && ! -e "$keys" && ! -e "$client" && ! -e "$unit.socket" && ! -e "$unit.service" ]]
python3 -IB test_relay.py
systemd-analyze verify --man=no "$PWD/weiban-free-production.socket" "$PWD/weiban-free-production.service"
install -d -m 0755 -o root -g root "$app" "$client"
install -d -m 0700 -o root -g root "$keys"
install -m 0644 relay.py "$app/relay.py"
openssl req -newkey rsa:3072 -x509 -nodes -days 365 -subj '/CN=free.weiban.internal' \
 -addext 'subjectAltName=DNS:free.weiban.internal' -addext 'extendedKeyUsage=serverAuth' \
 -keyout "$keys/server.key" -out "$client/server.crt" 2>/dev/null
chmod 0600 "$keys/server.key"
chmod 0644 "$client/server.crt"
install -m 0644 weiban-free-production.socket "$unit.socket"
install -m 0644 weiban-free-production.service "$unit.service"
systemctl daemon-reload
systemctl enable --now weiban-free-production.socket
test -S "$client/relay.sock"
test "$(stat -c %u:%a "$client/relay.sock")" == 1000:600
openssl x509 -in "$client/server.crt" -noout -enddate
