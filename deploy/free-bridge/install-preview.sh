#!/usr/bin/env bash
# Install on the staging host only, out of tree. No changes to the aggregation service.
set -euo pipefail
umask 077
[[ $EUID == 0 ]]
base=/var/lib/weiban-stage
mountpoint -q "$base/data"
[[ "$(realpath "$base/sealed")" == "$base/sealed" && -d "$base/sealed/app" ]]
[[ "$(stat -c %u "$base/sealed/app")" == 1000 ]]
[[ "$(stat -c %u:%a "$base")" == 0:700 && "$(stat -c %u:%a "$base/sealed")" == 0:700 ]]
[[ -f relay.py && -f weiban-free-preview.socket && -f weiban-free-preview.service ]]
app=/opt/weiban-free-preview
keys=/etc/weiban-free-preview
client="$base/sealed/free"
unit=/etc/systemd/system/weiban-free-preview
[[ ! -L "$app" && ! -L "$keys" && ! -L "$client" ]]
[[ ! -e "$app" && ! -e "$keys" && ! -e "$client" && ! -e "$unit.socket" && ! -e "$unit.service" ]]
python3 -IB test_relay.py
systemd-analyze verify --man=no "$PWD/weiban-free-preview.socket" "$PWD/weiban-free-preview.service"
install -d -m 0755 -o root -g root "$app" "$client"
install -d -m 0700 -o root -g root "$keys"
install -m 0644 relay.py "$app/relay.py"
openssl req -newkey rsa:3072 -x509 -nodes -days 365 -subj '/CN=free.weiban.internal' \
 -addext 'subjectAltName=DNS:free.weiban.internal' -addext 'extendedKeyUsage=serverAuth' \
 -keyout "$keys/server.key" -out "$client/server.crt" 2>/dev/null
chmod 0600 "$keys/server.key"
chmod 0644 "$client/server.crt"
install -m 0644 weiban-free-preview.socket "$unit.socket"
install -m 0644 weiban-free-preview.service "$unit.service"
systemctl daemon-reload
systemctl enable --now weiban-free-preview.socket
test -S "$client/relay.sock"
test "$(stat -c %u:%a "$client/relay.sock")" == 1000:600
openssl x509 -in "$client/server.crt" -noout -enddate
