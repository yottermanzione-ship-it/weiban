#!/usr/bin/env bash
# Install on the administrative host only, out of tree. No changes to the aggregation service.
set -euo pipefail
umask 077
[[ $EUID == 0 ]]
base=/var/lib/weiban-beijing-prod
[[ "$(realpath "$base/app-secrets")" == "$base/app-secrets" ]]
[[ "$(stat -c %u:%a "$base")" == 0:700 && "$(stat -c %u:%a "$base/app-secrets")" == 0:755 ]]
[[ "$(docker inspect -f '{{.State.Health.Status}}' weiban-bj-prod-app-1)" == healthy ]]
[[ "$(docker exec weiban-bj-prod-app-1 id -u)" == 1000 ]]
[[ -f relay.py && -f weiban-free-admin.socket && -f weiban-free-admin.service ]]
app=/opt/weiban-free-admin
keys=/etc/weiban-free-admin
client="$base/app-secrets/free"
unit=/etc/systemd/system/weiban-free-admin
[[ ! -L "$app" && ! -L "$keys" && ! -L "$client" ]]
[[ ! -e "$app" && ! -e "$keys" && ! -e "$client" && ! -e "$unit.socket" && ! -e "$unit.service" ]]
python3 -IB -c 'import ast,pathlib;ast.parse(pathlib.Path("relay.py").read_text())'
systemd-analyze verify --man=no "$PWD/weiban-free-admin.socket" "$PWD/weiban-free-admin.service"
install -d -m 0755 -o root -g root "$app" "$client"
install -d -m 0700 -o root -g root "$keys"
install -m 0644 relay.py "$app/relay.py"
openssl req -newkey rsa:3072 -x509 -nodes -days 365 -subj '/CN=free.weiban.internal' \
 -addext 'subjectAltName=DNS:free.weiban.internal' -addext 'extendedKeyUsage=serverAuth' \
 -keyout "$keys/server.key" -out "$client/server.crt" 2>/dev/null
chmod 0600 "$keys/server.key"
chmod 0644 "$client/server.crt"
install -m 0644 weiban-free-admin.socket "$unit.socket"
install -m 0644 weiban-free-admin.service "$unit.service"
systemctl daemon-reload
systemctl enable --now weiban-free-admin.socket
test -S "$client/relay.sock"
test "$(stat -c %u:%a "$client/relay.sock")" == 1000:600
openssl x509 -in "$client/server.crt" -noout -enddate
