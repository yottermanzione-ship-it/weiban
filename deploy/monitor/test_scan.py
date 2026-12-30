"""Run the exact reconciliation SELECT on ephemeral PostgreSQL tables, never application tables."""
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import subprocess
import sys

spec = importlib.util.spec_from_file_location("sample", Path(__file__).with_name("sample.py"))
sampler = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sampler)
fixture = """
BEGIN;
SET LOCAL statement_timeout=5000;
CREATE TEMP TABLE scan_orders(id text, user_id text, amount_fen int, points int, kind text,
    channel text, status text, paid_at timestamptz, ledger_entry_id text, membership_order_id text);
CREATE TEMP TABLE accounts(id text,user_id text);
CREATE TEMP TABLE ledger_entries(id text,account_id text,type text,amount_micros bigint,purpose text,idempotency_key text);
CREATE TEMP TABLE membership_orders(id text,user_id text,price_fen int,client_order_id text,bonus_points int);
CREATE TEMP TABLE scan_receipts(id text,order_id text,amount_fen int,channel text,status text,reason text,received_at timestamptz);
CREATE TEMP TABLE settings(key text,value jsonb);
CREATE TEMP TABLE scan_devices(active boolean,listener_connected boolean,last_seen_at timestamptz,queued int);
INSERT INTO settings VALUES('scan_payment','{"enabled":true,"cutoverConfirmed":true}');
INSERT INTO scan_devices VALUES(true,true,now(),0);
INSERT INTO scan_orders VALUES
 ('1','u',500,500,'recharge','wechat','paid',now(),'L',NULL),
 ('2','u',300,0,'membership','alipay','paid',now(),NULL,'M'),
 ('3','u',500,500,'recharge','wechat','pending',NULL,NULL,NULL);
INSERT INTO scan_receipts VALUES
 ('a','1',500,'wechat','matched','automatic',now()),
 ('b','2',300,'alipay','matched','manual',now()),
 ('c',NULL,1,'wechat','review','notice_summary',now()),
 ('d',NULL,1,'wechat','ignored','no_order',now());
INSERT INTO accounts VALUES ('A','u');
INSERT INTO ledger_entries VALUES ('L','A','admin_grant',5000000,'scan_recharge','scan_payment:1');
INSERT INTO membership_orders VALUES ('M','u',300,'2',0);
"""
changes = [
    ("", (0, 0, False, False)),
    ("DELETE FROM ledger_entries;", (1, 0, False, False)),
    ("UPDATE accounts SET user_id='wrong';", (1, 0, False, False)),
    ("UPDATE ledger_entries SET amount_micros=5;", (1, 0, False, False)),
    ("DELETE FROM membership_orders;", (1, 0, False, False)),
    ("UPDATE membership_orders SET client_order_id='other';", (1, 0, False, False)),
    ("UPDATE scan_receipts SET amount_fen=1 WHERE id='a';", (1, 0, False, False)),
    ("DELETE FROM scan_receipts WHERE status='matched';", (2, 0, False, False)),
    ("UPDATE scan_receipts SET status='review' WHERE id='d';", (0, 1, False, False)),
    ("UPDATE scan_devices SET last_seen_at=now()-interval '3 minutes';", (0, 0, True, False)),
    ("UPDATE scan_devices SET queued=3;", (0, 0, False, True)),
    ("DELETE FROM settings; DELETE FROM scan_devices;", (0, 0, False, False)),
    ("UPDATE scan_orders SET user_id=NULL; DELETE FROM ledger_entries;", (0, 0, False, False)),
    ("UPDATE scan_orders SET status='expired' WHERE id='1';", (1, 0, False, False)),
]
if __name__ == "__main__":
    db = os.environ.get("PGDATABASE", "")
    if os.getenv("PGHOST") != "127.0.0.1" or not db.endswith("_test") or len(sys.argv) != 2:
        raise SystemExit("Only a dedicated local *_test database is allowed")
    def sql(keys):
        query = sampler.scan_sql(keys).split("WITH anomalies", 1)[1].split("ROLLBACK;", 1)[0]
        return "WITH anomalies" + query.replace("billing.", "pg_temp.")
    key = hashlib.sha256(b"d:no_order").hexdigest()
    second = hashlib.sha256(b"u:notice_uncertain").hexdigest()
    revived = "UPDATE scan_receipts SET status='review' WHERE id='d';"
    uncertain = "INSERT INTO scan_receipts VALUES ('u',NULL,1,'wechat','review','notice_uncertain',now());"
    scoped = [
        (revived + uncertain, (0, 0, False, False)),
        (revived + "UPDATE scan_receipts SET reason='ambiguous' WHERE id='d';", (0, 1, False, False)),
        (revived + "UPDATE scan_receipts SET order_id='3' WHERE id='d';", (0, 1, False, False)),
        (revived + "INSERT INTO scan_receipts VALUES ('e',NULL,1,'wechat','review','no_order',now());",
         (0, 1, False, False)),
        (revived + uncertain + "DELETE FROM ledger_entries;", (1, 0, False, False)),
        ("UPDATE scan_receipts SET status='matched',order_id='3' WHERE id='d';", (1, 0, False, False)),
        (revived + "UPDATE scan_devices SET queued=1,listener_connected=false;", (0, 0, True, True)),
    ]
    rows = [fixture]
    for cases, keys in [(changes, []), (scoped, [key, second])]:
        for statement, _ in cases:
            rows.extend(["SAVEPOINT stage;", statement, sql(keys), "ROLLBACK TO SAVEPOINT stage;"])
    rows.append("ROLLBACK;")
    data = subprocess.check_output([sys.argv[1], "-XqAtw", "-h", "127.0.0.1",
                                    "-d", db, "-v", "ON_ERROR_STOP=1"],
                                   timeout=20, input="\n".join(rows).encode("ascii"))
    measured = [json.loads(row) for row in data.splitlines()]
    if len(measured) != len(changes + scoped):
        raise RuntimeError("missing samples")
    for index, (row, (_, expected)) in enumerate(zip(measured, changes + scoped)):
        if tuple(row[k] for k in ("missing","review","deviceDown","deviceQueue")) != expected:
            raise RuntimeError(f"case {index} did not match")
    print(f"{len(measured)} isolated PostgreSQL scenarios passed")
