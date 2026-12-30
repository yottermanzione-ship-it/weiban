"""Privileged, no-input preflight for Beijing. Publishes only service names and counters."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time

ROOT = Path('/run/weiban-monitor-sample')
ACK = Path('/etc/weiban-monitor.reviewed')
SCAN = """BEGIN READ ONLY;
SET LOCAL statement_timeout=3500;
SET LOCAL lock_timeout=350;
SET LOCAL idle_in_transaction_session_timeout=5000;
WITH anomalies AS (
 SELECT o.id FROM billing.scan_orders o
 WHERE o.status='paid' AND o.user_id IS NOT NULL AND (
   o.paid_at IS NULL OR NOT EXISTS (
    SELECT 1 FROM billing.scan_receipts r WHERE r.order_id=o.id
    AND r.status='matched' AND r.amount_fen=o.amount_fen AND r.channel=o.channel
   ) OR (o.points>0 AND NOT EXISTS (
    SELECT 1 FROM billing.ledger_entries e JOIN billing.accounts a ON a.id=e.account_id
    WHERE e.id=o.ledger_entry_id AND a.user_id=o.user_id
    AND e.type='admin_grant' AND e.amount_micros=o.points::bigint*10000
    AND e.purpose=CASE WHEN o.kind='membership' THEN 'membership_bonus' ELSE 'scan_recharge' END
    AND e.idempotency_key='scan_payment:'||o.id::text
   )) OR (o.kind='membership' AND NOT EXISTS (
    SELECT 1 FROM billing.membership_orders m WHERE m.id=o.membership_order_id
    AND m.user_id=o.user_id AND m.price_fen=o.amount_fen
    AND m.client_order_id=o.id AND m.bonus_points=o.points
   )) OR (o.kind='recharge' AND o.points<=0)
 )
 UNION
 SELECT coalesce(r.order_id,r.id) FROM billing.scan_receipts r
 LEFT JOIN billing.scan_orders o ON o.id=r.order_id
 WHERE r.status='matched' AND (o.id IS NULL OR o.status<>'paid'
    OR o.amount_fen<>r.amount_fen OR o.channel<>r.channel)
), open_notices AS (
 SELECT received_at FROM billing.scan_receipts
 WHERE status='review' AND reason<>'notice_summary'
   AND NOT (order_id IS NULL AND reason IN ('no_order','notice_uncertain') AND
      encode(sha256(convert_to(id::text||':'||reason,'UTF8')),'hex') = ANY('{}'::text[]))
), active AS (
 SELECT EXISTS (SELECT 1 FROM billing.settings WHERE key='scan_payment' AND
    value->>'enabled'='true' AND value->>'cutoverConfirmed'='true') AS enabled
)
SELECT json_build_object(
 'missing',(SELECT count(*) FROM anomalies),
 'review',(SELECT count(*) FROM open_notices),
 'lastReview',coalesce((SELECT floor(extract(epoch FROM max(received_at))*1000)::bigint FROM open_notices),0),
 'deviceDown',(active.enabled AND NOT EXISTS (
     SELECT 1 FROM billing.scan_devices WHERE active AND listener_connected AND
     last_seen_at > now()-interval '2 minutes' AND last_seen_at<=now()+interval '30 seconds')),
 'deviceQueue',(active.enabled AND EXISTS (SELECT 1 FROM billing.scan_devices WHERE active AND queued>0))
) FROM active;
ROLLBACK;
"""


def review_keys(monitor):
    try:
        record = monitor.read_private(ACK, 0, 0o600, 32768)
    except FileNotFoundError:
        return []
    if type(record) is not dict or set(record) != {"keys"}:
        raise ValueError()
    return record["keys"]


def scan_sql(keys):
    # Only suppress the exact unlinked receipt and reason approved by the owner.
    # All order, ledger and device checks remain independent, even for manual matches.
    if (type(keys) is not list or len(keys) > 400
            or any(type(k) is not str or not re.fullmatch('[a-f0-9]{64}', k) for k in keys)
            or len(keys) != len(set(keys))):
        raise ValueError()
    return SCAN.replace("'{}'::text[]", "'{" + ",".join(keys) + "}'::text[]")


def scan_counts(monitor):
    # No shell interpolation, psql startup files, arbitrary arguments or DB login for the agent.
    data = subprocess.check_output([
        '/usr/bin/docker', 'exec', '-i', 'weiban-bj-prod-postgres-1',
        'psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1', '-U', 'weiban', '-d', 'weiban',
    ], input=scan_sql(review_keys(monitor)).encode('ascii'), cwd='/',
        env={'PATH': '/usr/bin:/bin', 'HOME': '/root'},
        stderr=subprocess.DEVNULL, timeout=6)
    if len(data) > 1024:
        raise ValueError()
    return json.loads(data)


def sample(monitor, now):
    result = {'at': now, 'containers': None, 'scan': None}
    try:
        result['containers'] = monitor.container_status()
    except Exception:
        pass
    try:
        data = scan_counts(monitor)
        monitor.validate_scan(data)
        result['scan'] = data
    except Exception:
        pass
    return result


def publish(data, gid):
    ROOT.mkdir(mode=0o700, exist_ok=True)
    meta = ROOT.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_mode & 0o027:
        raise ValueError()
    os.chown(ROOT, 0, gid, follow_symlinks=False)
    os.chmod(ROOT, 0o750)
    with tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(json.dumps(data).encode('ascii'))
            stream.flush()
            os.fchown(stream.fileno(), 0, gid)
            os.fchmod(stream.fileno(), 0o640)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, ROOT / 'host.json')
    finally:
        tmp.unlink(missing_ok=True)


if __name__ == '__main__':
    import grp
    import sys

    if os.geteuid() != 0 or len(sys.argv) != 1:
        raise SystemExit(2)
    try:
        spec = importlib.util.spec_from_file_location('monitor', '/opt/weiban-monitor/monitor.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        publish(sample(module, int(time.time())), grp.getgrnam('weiban-monitor').gr_gid)
    except Exception:
        print('Host sampling failed', file=sys.stderr)
        raise SystemExit(1)
