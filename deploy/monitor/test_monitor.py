"""Synthetic development tests. No live host, Docker daemon or network needed."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("monitor", Path(__file__).with_name("monitor.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
NOW = 1800000000
CONFIG = {
    "alerts": {"host": "alerts.invalid", "path": "/alerts", "token": "a" * 30},
    "heartbeat": {"host": "heartbeat.invalid", "path": "/beat", "token": "b" * 30},
    "paymentUid": 8123,
}


WX = {"alerts":{"type":"wecom"}, "heartbeat":None, "paymentUid":None, "hostSample":True}


class Monitor(unittest.TestCase):
    def test_flapping_device_does_not_silence_new_receipts(self):
        state = m.initial()
        def step(minute, down, gap=0):
            m.observe(state, {"scan_device":(2 if down else 0, None),
                              "scan_gap":(2 if gap else 0, gap)}, NOW + 60*minute)
            m.validate_state(state)
        step(0,True)
        self.assertEqual(state["queue"],[])
        step(1,True)
        for minute in range(2,102):
            step(minute,minute%5==0,1 if minute>=55 else 0)
        self.assertEqual([(e["key"],e["level"]) for e in state["queue"]],
                         [("scan_device",2),("scan_gap",2)])
        step(102,True,1)
        for minute in range(103,118):
            step(minute,False,1)
        self.assertEqual(len(state["queue"]),2)
        state=json.loads(json.dumps(state))
        step(118,False,1)
        self.assertEqual(state["queue"][-1]["key"],"scan_device")
        self.assertEqual(state["queue"][-1]["level"],0)
        self.assertNotIn("scan_stable_since",state)
        step(119,True,1)
        step(120,True,1)
        self.assertEqual(state["queue"][-1]["level"],2)
        self.assertEqual(len(state["queue"]),4)

    def test_device_needs_continuous_valid_recovery_samples(self):
        for mode in ("miss","gap","clock","old","too_fast"):
            state=m.initial()
            def step(t,level):
                m.observe(state,{} if level is None else {"scan_device":(level,None)},NOW+t)
                m.validate_state(state)
            step(0,2)
            step(60,2)
            for t in range(120,1020,60):
                step(t,0)
            if mode=="miss":
                step(990,None)
            if mode=="gap":
                step(1300,0)
            if mode=="clock":
                step(900,0)
            if mode=="old":
                state.pop("scan_stable_since")
            if mode=="too_fast":
                step(962,2)
            step(1020,0)
            self.assertEqual([e["level"] for e in state["queue"]],[2],mode)
            for t in range(1080,1980,60):
                step(t,0)
            self.assertEqual([e["level"] for e in state["queue"]],[2,0],mode)

    def test_missing_whole_tick_restarts_device_recovery(self):
        for offset in (-1,0,1):
            state=m.initial()
            for t in range(0,960,60):
                m.observe(state,{"scan_device": (2 if t<120 else 0,None)},NOW+t)
            for minute in range(15):
                m.observe(state,{"scan_device": (0,None)},NOW+1020+offset+minute*60)
            self.assertEqual([e["level"] for e in state["queue"]],[2])
            m.observe(state,{"scan_device":(0,None)},NOW+1920+offset)
            self.assertEqual([e["level"] for e in state["queue"]],[2,0])
        state=m.initial()
        for t in [0,60,*range(120,2400,120)]:
            m.observe(state,{"scan_device": (2 if t<120 else 0,None)},NOW+t)
        self.assertEqual([e["level"] for e in state["queue"]],[2])

    def test_exact_receipt_silence_keys(self):
        spec = importlib.util.spec_from_file_location("sample", Path(__file__).with_name("sample.py"))
        sampler = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sampler)
        key = "3" * 64
        with patch.object(m, "read_private", side_effect=FileNotFoundError):
            self.assertEqual(sampler.scan_sql(sampler.review_keys(m)), sampler.SCAN)
        with patch.object(m, "read_private", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                sampler.review_keys(m)
        # Use the same object-only decoder as production, including the exact on-disk envelope.
        with patch.object(m, "read_private", return_value=m.decode(json.dumps({"keys":[key]}).encode())):
            self.assertEqual(sampler.review_keys(m), [key])
            self.assertEqual(sampler.scan_sql(sampler.review_keys(m)).count(key), 1)
        for invalid in ({}, {"keys":[], "extra":True}, [key]):
            with patch.object(m, "read_private", return_value=invalid):
                with self.assertRaises(ValueError):
                    sampler.review_keys(m)
        for invalid in [None, {}, key, [True], [key, key], [key + "\n"], ["'"], ["1"] * 401]:
            with self.assertRaises(ValueError):
                sampler.scan_sql(invalid)
        self.assertEqual(sampler.scan_sql([key]).count(key), 1)

    @unittest.skipUnless(hasattr(m.os, "O_NOFOLLOW") and hasattr(m.os, "geteuid"), "Linux file ownership")
    def test_review_file_read_from_disk(self):
        spec = importlib.util.spec_from_file_location("sample", Path(__file__).with_name("sample.py"))
        sampler = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sampler)
        with tempfile.TemporaryDirectory() as directory:
            sampler.ACK = Path(directory) / "reviewed"
            keys = [f"{i:064x}" for i in range(14)]
            def unprivileged_read(path, uid, mode, limit):
                self.assertEqual((uid,mode,limit), (0,0o600,32768))
                return m.read_private(path, m.os.geteuid(), mode, limit)
            monitor = SimpleNamespace(read_private=unprivileged_read)
            self.assertEqual(sampler.review_keys(monitor), [])
            sampler.ACK.write_text(json.dumps({"keys":keys}))
            sampler.ACK.chmod(0o600)
            self.assertEqual(sampler.review_keys(monitor),keys)
            sampler.ACK.chmod(0o644)
            with self.assertRaises(ValueError):
                sampler.review_keys(monitor)
            sampler.ACK.chmod(0o600)
            for malformed in (json.dumps(keys), '{"keys":[],"keys":[]}', '{"keys":null}'):
                sampler.ACK.write_text(malformed)
                with self.assertRaises(ValueError):
                    sampler.scan_sql(sampler.review_keys(monitor))

    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(m, "timer_enabled", return_value=True))
        self.stack.enter_context(patch.object(m.os, "statvfs", create=True, return_value=SimpleNamespace(
            f_bavail=22000, f_frsize=1024**2, f_files=10000, f_favail=9100, f_blocks=40000, f_bfree=24000)))
        self.log = self.stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.stack.enter_context(patch("socket.getaddrinfo", side_effect=AssertionError))
        self.stack.enter_context(patch("socket.socket.connect", side_effect=AssertionError))
        self.shell = self.stack.enter_context(patch.object(m.subprocess, "check_output"))
        self.net = self.stack.enter_context(patch.object(m, "request", return_value={"ok": True}))
        self.mounted = self.stack.enter_context(patch.object(m, "credential", return_value="synthetic"))

    def test_linux_credential_mount_modes_and_ownership(self):
        root = SimpleNamespace(st_mode=stat.S_IFDIR|0o550,st_uid=0,st_gid=0)
        entry = SimpleNamespace(st_mode=stat.S_IFREG|0o440,st_uid=0,st_gid=0,
                                st_nlink=1,st_size=36)
        m.check_mount(root,entry,1000,1000,True)
        for field,value in (("st_mode",stat.S_IFREG|0o444),("st_mode",stat.S_IFREG|0o640),
                            ("st_mode",stat.S_IFLNK|0o400),("st_gid",1001),("st_size",65),
                            ("st_uid",1001),("st_nlink",2)):
            with patch.object(entry,field,value),self.assertRaises(ValueError):
                m.check_mount(root,entry,1000,1000,True)
        with self.assertRaises(ValueError):
            m.check_mount(root,entry,1000,1000,False)
        with patch.object(root,"st_mode",stat.S_IFDIR|0o570),self.assertRaises(ValueError):
            m.check_mount(root,entry,1000,1000,True)

    def test_quiet_day_still_checks_mount(self):
        self.simulate()
        self.mounted.side_effect=OSError("sensitive")
        with patch.object(m, "collect", return_value={}),patch.object(m,"load_sample",return_value={}), \
             patch.object(m,"wecom_send") as send:
            self.assertEqual(m.locked_check(WX,NOW),1)
            send.assert_not_called()
            self.mounted.assert_called_once()
            self.assertNotIn("sensitive",self.log.getvalue())

    def test_accepted_but_not_saved_raises_emergency_and_preserves_old_queue(self):
        path=self.simulate()
        state=m.initial()
        state["queue"]=[{"key":"scan_gap","level":2,"value":1,"at":NOW,"id":"a"*32}]
        m.save(state)
        original=m.save
        calls=0
        def unreliable(data):
            nonlocal calls
            calls+=1
            if calls>1:raise OSError("full")
            original(data)
        with patch.object(m,"collect",return_value={}),patch.object(m,"load_sample",return_value={}), \
             patch.object(m,"wecom_send",return_value=1),patch.object(m,"emergency") as emergency, \
             patch.object(m,"save",side_effect=unreliable):
            self.assertEqual(m.locked_check(WX,NOW),1)
            emergency.assert_called_once()
            self.assertIn("保存确认失败",self.log.getvalue())
            self.assertEqual(m.decode(path.read_bytes())["queue"],state["queue"])

    def test_emergency_cooldown(self):
        import time
        marker=Path(self.stack.enter_context(tempfile.TemporaryDirectory()))/"cooldown"
        with patch.object(m,"COOLDOWN",marker),patch.object(m,"wecom_send",return_value=1) as send:
            now=int(time.time())
            m.emergency(m.WECOM,now)
            m.emergency(m.WECOM,now+61)
            self.assertEqual(send.call_count,1)
            m.emergency(m.WECOM,now+901)
            self.assertEqual(send.call_count,2)
            self.assertEqual(send.call_args.args[0][0]["key"],"monitor")

    def test_timer_independent_of_successful_oneshot(self):
        root=Path(__file__).parent
        clock=(root/"weiban-monitor.timer").read_text(encoding="utf-8")
        self.assertIn("OnCalendar=minutely",clock)
        self.assertNotIn("OnUnitActiveSec=",clock)
        service=(root/"weiban-monitor.service").read_text(encoding="utf-8")
        self.assertIn("NoNewPrivileges=yes",service)
        self.assertIn("LoadCredential=wecom:",service)

    def test_wecom_config_is_explicit_and_does_not_mix_two_billing_sources(self):
        m.validate_config(WX)
        for cfg in [dict(WX, alerts={"type":"wecom", "path":"external"}),
                    dict(WX, paymentUid=8123), dict(WX, hostSample=1),
                    dict(CONFIG, heartbeat=None), dict(WX, alerts="wecom")]:
            with self.assertRaises((ValueError, TypeError)):
                m.validate_config(cfg)

    def test_wecom_exact_destination_and_ack_required(self):
        pending = [{"key":"scan_gap", "value":1, "at":NOW, "level":2, "id":"9"*32}]
        with patch.object(m, "credential", return_value="synthetic-only"), \
             patch.object(m.http.client, "HTTPSConnection") as tls:
            response = tls.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"errcode":0}'
            self.assertEqual(m.wecom_send(pending), 1)
            self.assertEqual(tls.call_args.args[0], "qyapi.weixin.qq.com")
            method, path, data, headers = tls.return_value.request.call_args.args
            self.assertEqual((method, path), ("POST", "/cgi-bin/webhook/send?key=synthetic-only"))
            self.assertNotIn("Authorization", headers)
            message = json.loads(data)
            self.assertEqual(set(message), {"msgtype", "text"})
            self.assertEqual(message["msgtype"], "text")
            self.assertNotIn("synthetic-only", str(message))
            self.assertNotIn("9"*32, str(message))
            self.assertIn("1 笔", message["text"]["content"])
            for raw in [b'{}', b'{"errcode":false}', b'{"errcode":"0"}', b'{"errcode":93000}',
                        b'{"errcode":0,"errcode":1}', b'{"errcode":0}'+b' '*16384]:
                response.read.return_value = raw
                with self.assertRaises(ValueError):
                    m.wecom_send(pending)
            response.status = 307
            with self.assertRaises(ValueError):
                m.wecom_send(pending)
            self.assertEqual(tls.return_value.close.call_count, 8)

    def test_wecom_acknowledged_chunks_only_and_no_empty_messages(self):
        path = self.simulate()
        with patch.object(m, "collect", return_value={}), patch.object(m, "load_sample",return_value={}), \
             patch.object(m, "wecom_send") as send:
            self.assertEqual(m.locked_check(WX, NOW), 0)
            send.assert_not_called()
            state = m.initial()
            state["queue"] = [{"key":"scan_gap","level":2,"value":n+1,
                               "at":NOW,"id":f"{n:032x}"} for n in range(63)]
            m.save(state)
            message, accepted = m.wecom_text(state["queue"])
            self.assertLessEqual(len(message.encode()),1850)
            self.assertLess(accepted,63)
            send.side_effect = [accepted, TimeoutError("hidden credential")]
            self.assertEqual(m.locked_check(WX,NOW+60),1)
            left = m.decode(path.read_bytes())["queue"]
            self.assertEqual(left, state["queue"][accepted:])
            self.assertNotIn("hidden credential",self.log.getvalue())
            send.side_effect = lambda events: m.wecom_text(events)[1]
            for i in range(4):
                m.locked_check(WX, NOW+120+i*60)
            self.assertEqual(m.decode(path.read_bytes())["queue"],[])
            self.net.assert_not_called()

    def test_scan_order_gap_and_receipt_review_are_different_and_recover(self):
        self.simulate()
        report = self.sample()
        report["scan"].update(missing=1, review=14, deviceDown=True, deviceQueue=True)
        observed = m.collect(None, NOW, host_sample=report)
        self.assertEqual(observed["scan_gap"],(2,1))
        self.assertEqual(observed["scan_review"],(1,14))
        self.assertEqual(observed["scan_device"],(2,None))
        self.assertEqual(observed["scan_queue"],(1,None))
        self.assertEqual(observed["payment_feed"],(0,None))
        self.assertEqual(observed["app"],(0,None))
        self.assertNotIn("payment", observed)
        bad = self.sample()
        bad["scan"]["missing"] = True
        missing = m.collect(None, NOW, host_sample=bad)
        self.assertNotIn("scan_gap", missing)
        self.assertEqual(missing["payment_feed"],(2,None))
        lost=m.collect(None,NOW,host_sample={})
        self.assertNotIn("scan_review",lost)
        self.assertEqual(lost["docker_probe"],(2,None))
        self.assertEqual(lost["payment_feed"],(2,None))
        self.containers.assert_not_called()
        self.payment_count.assert_not_called()

    @staticmethod
    def sample():
        return {"at": NOW, "containers":list(m.SERVICES),
                "scan":{"missing":0,"review":0,"lastReview":0,"deviceDown":False,"deviceQueue":False}}

    def test_new_receipt_count_may_stay_same_and_stale_sample_never_clears(self):
        state=m.initial()
        for i,stamp in enumerate([9,9,9,9,9,10,9,11,11]):
            m.observe(state,{"scan_review":(1,14)}, NOW+60*i,last_review=stamp)
            m.validate_state(state)
        self.assertEqual([e["at"]-NOW for e in state["queue"]],[60,480])
        m.observe(state,{}, NOW+540)
        m.observe(state,{"scan_review":(0,0)},NOW+600)
        self.assertEqual(len(state["queue"]),2)
        m.observe(state,{"scan_review":(0,0)},NOW+660)
        self.assertEqual(state["queue"][-1]["level"],0)
        with patch.object(m,"read_sample",return_value=self.sample()):
            self.assertEqual(m.load_sample(NOW)["at"],NOW)
            for time in [NOW+31,NOW-6]:
                with self.assertRaises(ValueError):
                    m.load_sample(time)

    def test_root_sampler_is_bounded_read_only_and_drops_unknown_fields(self):
        self.stack.enter_context(patch.object(m, "read_private", side_effect=FileNotFoundError))
        spec=importlib.util.spec_from_file_location("sample",Path(__file__).with_name("sample.py"))
        sampler=importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sampler)
        # No test may read the host's actual preview ledger.
        self.stack.enter_context(patch.object(sampler, "PREVIEW", SimpleNamespace(lstat=unittest.mock.Mock(side_effect=FileNotFoundError))))
        example=self.sample()
        self.shell.side_effect=["app|False|running|Up\n",json.dumps(example["scan"]).encode()]
        result=sampler.sample(m,NOW)
        self.assertEqual(result["containers"],["app"])
        self.assertEqual(result["scan"],example["scan"])
        command=self.shell.call_args
        self.assertEqual(command.args[0][:4],["/usr/bin/docker","exec","-i","weiban-bj-prod-postgres-1"])
        self.assertLessEqual(command.kwargs["timeout"],6)
        self.assertTrue(command.kwargs["input"].startswith(b"BEGIN READ ONLY;"))
        self.assertTrue(command.kwargs["input"].strip().endswith(b"ROLLBACK;"))
        self.assertNotIn("notice_ciphertext",sampler.SCAN)
        self.assertIn("reason<>'notice_summary'",sampler.SCAN)
        self.shell.side_effect=[TimeoutError(),json.dumps(dict(example["scan"],extra='secret')).encode()]
        self.assertEqual(sampler.sample(m,NOW),{"at":NOW,"containers":None,"scan":None})

    def test_actual_state_flow_is_quiet_on_continuing_faults_and_recovers(self):
        path=self.simulate()
        samples=self.sample()
        self.memory.return_value=50
        self.disk.return_value=55
        self.backup_ok.return_value=True
        self.healthy.return_value=True
        batches=[]
        def delivered(events):
            batches.append([(e["key"],e["level"]) for e in events])
            return len(events)
        with patch.object(m,"load_sample",return_value=samples),patch.object(m,"wecom_send",side_effect=delivered):
            for i in range(10):
                if i==1:samples["scan"]["missing"]=1
                if i==7:samples["scan"]["missing"]=0
                self.assertEqual(m.locked_check(WX,NOW+i*60),0)
        self.assertEqual(batches,[[("scan_gap",2)],[("scan_gap",0)]])
        self.assertEqual(m.decode(path.read_bytes())["queue"],[])

    def test_linux_probes(self):
        with patch.object(Path, "read_text", return_value=(
                "MemTotal: 1000 kB\nMemFree: 5 kB\nMemAvailable: 100 kB\n")):
            self.assertEqual(m.memory(), 10)
        fs = SimpleNamespace(f_blocks=110, f_bfree=30, f_bavail=20)
        with patch.object(m.os, "statvfs", create=True, return_value=fs):
            self.assertEqual(m.disk(), 80)
        self.shell.return_value = (
            "app|False|restarting|Restarting\napp|True|running|Up\n"
            "postgres|false|running|Up (unhealthy)\ncaddy|False|running|Up\n")
        self.assertEqual(m.container_status(), ["caddy"])
        args = self.shell.call_args.args[0]
        self.assertIn("label=com.docker.compose.project=weiban-bj-prod", args)
        self.assertEqual(args[:2], ["/usr/bin/docker", "ps"])
        self.shell.return_value = b'["app","caddy"]'
        self.assertEqual(m.containers(), ["app", "caddy"])
        self.assertIn("--container-status", self.shell.call_args.args[0])

    def test_public_health(self):
        report = {"role": "all", "status": "ok",
                  "checks": {"database": {"ok": True}, "crypto": {"configured": True}}}
        self.net.return_value = report
        self.assertTrue(m.healthy())
        self.net.assert_called_with("app.weiban.online", "/health")
        for update in ({"status": "degraded"}, {"role": "worker"},
                       {"checks": {"database": {"ok": False}}}):
            self.net.return_value = {**report, **update}
            self.assertFalse(m.healthy())

    def test_resource_boundaries_and_unknown(self):
        with patch.object(m, "memory", side_effect=[11, 10, 5, OSError()]), \
                patch.object(m, "disk", side_effect=[79, 80, 90, OSError()]), \
                patch.object(m, "containers", side_effect=TimeoutError), \
                patch.object(m, "healthy", side_effect=TimeoutError), \
                patch.object(m, "payment_count") as payment:
            for level in (0, 1, 2):
                readings = m.collect(None, NOW)
                self.assertEqual(readings["disk"][0], level)
                self.assertEqual(readings["memory"][0], level)
                self.assertNotIn("app", readings)
                self.assertNotIn("payment", readings)
                self.assertEqual(readings["health"][0], 2)
                self.assertEqual(readings["docker_probe"][0], 2)
            payment.assert_not_called()
            payment.side_effect = ValueError("sensitive")
            readings = m.collect(8123, NOW)
            for key in ("payment_feed", "disk_probe", "memory_probe"):
                self.assertEqual(readings[key][0], 2)
            for key in ("payment", "memory", "disk"):
                self.assertNotIn(key, readings)

    def test_streak_escalation_unknown_recovery(self):
        state = m.initial()
        for t, used in [(0, 83), (5, 85), (60, 74), (120, 91), (360, 89), (420, 91),
                        (480, 92), (540, 93), (600, None), (660, 70), (720, 71)]:
            readings = {} if used is None else {"disk": (2 if used >= 90 else int(used >= 80), used)}
            m.observe(state, readings, NOW + t)
        self.assertEqual([(e["level"], e["at"] - NOW) for e in state["queue"]],
                         [(1, 420), (2, 480), (0, 720)])

    def test_backup_status_stale_failure_and_recovery(self):
        base = "LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainExitTimestamp=@"
        self.shell.return_value = base + str(NOW - 3600)
        self.assertTrue(m.backup_ok(NOW))
        self.shell.return_value = base + str(NOW - 30 * 3600 - 1)
        self.assertFalse(m.backup_ok(NOW))
        self.shell.return_value = base.replace("success", "exit-code") + str(NOW - 1)
        self.assertFalse(m.backup_ok(NOW))
        self.shell.return_value = base.replace("inactive", "activating") + str(NOW - 1)
        self.assertIsNone(m.backup_ok(NOW))
        self.shell.return_value = base.replace("loaded", "not-found") + "0"
        with self.assertRaises(ValueError):
            m.backup_ok(NOW)

    def test_new_pending_order_while_another_remains_and_feed_break(self):
        state = m.initial()
        for minute, pending in [(0, 1), (1, 1), (2, 2), (3, 2), (5, 2), (6, 2), (7, 2),
                                (8, None), (9, None), (10, 1), (11, 1), (12, 2), (13, 2),
                                (14, 0), (15, 0)]:
            readings = {} if pending is None else {"payment": (2 if pending else 0, pending)}
            m.observe(state, readings, NOW + minute * 60)
            m.validate_state(state)
        self.assertEqual([(e["value"], e["level"]) for e in state["queue"]],
                         [(1, 2), (2, 2), (2, 2), (0, 0)])
        self.assertNotIn("订单号", self.log.getvalue())

    def test_one_sample_increase_does_not_wake_operator(self):
        state = m.initial()
        for t, n in enumerate([1, 1, 1, 1, 1, 1, 2, 1, 2, 2]):
            m.observe(state, {"payment": (2, n)}, NOW + t * 60)
            m.validate_state(state)
            if t in (6, 7, 8):
                self.assertEqual(len(state["queue"]), 1)
        self.assertEqual([(e["at"], e["value"]) for e in state["queue"]],
                         [(NOW + 60, 1), (NOW + 540, 2)])

    def test_free_disk_and_inodes_have_independent_floors(self):
        fs = SimpleNamespace(f_bavail=3072, f_frsize=1024**2, f_files=1000, f_favail=30)
        readings = m.capacity(fs, 14_746_983_648)
        self.assertEqual(readings["available"], (2, 3072))
        self.assertEqual(readings["inodes"], (2, 3))
        self.assertGreater(readings["backup_space"][1], 16000)
        state = m.initial()
        m.observe(state, readings, NOW)
        self.assertFalse(state["queue"])
        m.observe(state, readings, NOW + 60)
        self.assertEqual(len(state["queue"]), 3)
        m.validate_state(state)
        fs.f_bavail = 24000
        fs.f_favail = 500
        for t in [120, 180]:
            m.observe(state, m.capacity(fs, 14_746_983_648), NOW+t)
        self.assertEqual([e["level"] for e in state["queue"][-3:]], [0]*3)
        self.assertNotIn("backup_space", m.capacity(fs, None))

    def test_backup_timer_disabled_is_separate_from_failed_backup(self):
        self.simulate()
        with patch.object(m, "timer_enabled", return_value=False):
            readings = m.collect(8123, NOW, last_backup=14_746_983_648)
            self.assertEqual(readings["backup_timer"], (1, None))
            self.assertEqual(readings["backup"], (2, None))
            self.assertEqual(readings["backup_space"], (0, 0))
        with patch.object(m, "timer_enabled", side_effect=OSError()):
            readings = m.collect(8123, NOW)
            self.assertEqual(readings["timer_probe"], (1, None))
            self.assertNotIn("backup_timer", readings)
        m.validate_config(dict(CONFIG, lastBackupBytes=14_746_983_648))
        for n in [0, -1, True, "40"]:
            with self.assertRaises(ValueError):
                m.validate_config(dict(CONFIG, lastBackupBytes=n))

    def test_boot_without_stamp_and_failed_backup(self):
        base = "LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainExitTimestamp="
        history = m.initial()
        self.shell.return_value = base
        with self.assertRaises(ValueError):
            m.backup_ok(NOW, history)
        self.shell.return_value = base + "@" + str(NOW + 1)
        self.assertTrue(m.backup_ok(NOW, history))
        self.shell.return_value = base
        self.assertTrue(m.backup_ok(NOW + 600, history))
        self.assertFalse(m.backup_ok(NOW + 31 * 3600, history))
        self.shell.return_value = base.replace("inactive", "failed")
        self.assertFalse(m.backup_ok(NOW + 900, history))
        self.assertNotIn("backup_last_success", history)
        self.shell.return_value = base + "@" + str(NOW + 120)
        with self.assertRaises(ValueError):
            m.backup_ok(NOW, history)

    def test_starting_container_is_not_yet_healthy(self):
        self.shell.return_value = ("app|False|running|Up 71 seconds (health: starting)\n"
                                   "postgres|False|running|Up 5 hours (healthy)\n")
        self.assertEqual(m.container_status(), ["postgres"])

    def test_payment_read_only_contract(self):
        good = {"v": 1, "pending": 3, "checkedAt": NOW}
        with patch.object(m.os, "open", return_value=12) as opened, \
                patch.object(m.os, "close"), patch.object(m.os, "fstat", return_value=SimpleNamespace(
                    st_mode=stat.S_IFDIR | 0o750, st_uid=8123)), \
                patch.object(m.os, "O_DIRECTORY", 1, create=True), \
                patch.object(m.os, "O_NOFOLLOW", 2, create=True), \
                patch.object(m, "read_private", return_value=good) as read:
            self.assertEqual(m.payment_count(8123, NOW), 3)
            opened.assert_called_with(m.PAYMENT, m.os.O_RDONLY | 1 | 2)
            read.assert_called_with("payment.json", 8123, 0o640, 512, 12)
            for change in ({"pending": True}, {"checkedAt": NOW - 301}, {"checkedAt": NOW + 31},
                           {"pending": -1}, {"pending": 1000000}, {"v": 2}, {"order": "secret"}):
                read.return_value = {**good, **change}
                with self.assertRaises(ValueError):
                    m.payment_count(8123, NOW)
        with self.assertRaises(ValueError):
            m.decode(b'{"pending": 1, "pending": 2}')
        for mode, uid, links in [(stat.S_IFIFO | 0o640, 8123, 1), (stat.S_IFREG | 0o644, 8123, 1),
                                 (stat.S_IFREG | 0o640, 0, 1), (stat.S_IFREG | 0o640, 8123, 2)]:
            with self.assertRaises(ValueError):
                m.check_owner(SimpleNamespace(st_mode=mode, st_uid=uid, st_nlink=links), 8123, 0o640)

    def test_private_input_is_bounded_and_never_follows_links(self):
        data = b'{"v":1}'
        info = SimpleNamespace(st_mode=stat.S_IFREG | 0o640, st_uid=8123, st_nlink=1,
                               st_size=len(data))
        with patch.object(m.os, "open", return_value=15) as opened, \
                patch.object(m.os, "fdopen", side_effect=lambda *args: io.BytesIO(data)), \
                patch.object(m.os, "fstat", return_value=info), \
                patch.object(m.os, "O_NOFOLLOW", 2, create=True), \
                patch.object(m.os, "O_NONBLOCK", 4, create=True):
            self.assertEqual(m.read_private("payment.json", 8123, 0o640, 512, 12), {"v": 1})
            opened.assert_called_once_with("payment.json", m.os.O_RDONLY | 2 | 4, dir_fd=12)
            for size in (513, 1):
                info.st_size = size
                with self.assertRaises(ValueError):
                    m.read_private("payment.json", 8123, 0o640, 512, 12)
            opened.side_effect = OSError("symlink")
            with self.assertRaises(OSError):
                m.read_private("payment.json", 8123, 0o640, 512, 12)

    def test_transport_guard(self):
        m.validate_config(CONFIG)
        for change in ({"path": "/test?token=a"}, {"host": "http://example.invalid"},
                       {"host": "heartbeat.invalid"}, {"token": "x\n" * 30}):
            with self.assertRaises(ValueError):
                m.validate_config({**CONFIG, "alerts": {**CONFIG["alerts"], **change}})
        with patch.object(m.http.client, "HTTPSConnection") as factory:
            connection = factory.return_value
            response = connection.getresponse.return_value
            response.status = 302
            with self.assertRaises(ValueError):
                REQUEST("alerts.invalid", "/", {}, "synthetic")
            connection.request.assert_called_once()
            connection.close.assert_called_once()
            response.status = 200
            response.read.return_value = b"x" * 16385
            with self.assertRaises(ValueError):
                REQUEST("alerts.invalid", "/")
            response.read.return_value = b'{"ok":true}'
            self.assertEqual(REQUEST("alerts.invalid", "/"), {"ok": True})
        self.net.return_value = {"ok": 1}
        with self.assertRaises(ValueError):
            m.post(CONFIG["alerts"], "alerts", [], NOW)

    def simulate(self):
        directory = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        path = directory / "state.json"
        path.write_text(json.dumps(m.initial()))
        self.stack.enter_context(patch.object(m, "STATE", directory))
        self.stack.enter_context(patch.object(m.os, "geteuid", create=True, return_value=1000))
        self.stack.enter_context(patch.object(m, "read_private", side_effect=lambda *a: m.decode(path.read_bytes())))
        self.stack.enter_context(patch.object(m, "sync_directory"))
        for key, value in (("memory", 4), ("disk", 93), ("containers", []),
                           ("healthy", False), ("backup_ok", False), ("payment_count", 2)):
            setattr(self, key, self.stack.enter_context(patch.object(m, key, return_value=value)))
        return path

    def test_optional_backup_basis_removal_closes_without_false_recovery(self):
        path = self.simulate()
        state = m.initial()
        state["samples"]["backup_space"] = [1, 1, NOW - 60]
        path.write_text(json.dumps(state))
        with patch.object(m, "collect", return_value={}):
            # No disk reading this round. Keep the incident open while still enabled.
            self.assertEqual(m.locked_check(dict(CONFIG, lastBackupBytes=100), NOW), 0)
            self.assertEqual(m.decode(path.read_bytes())["samples"]["backup_space"][0], 1)
            self.net.return_value = {"ok": False}
            self.assertEqual(m.locked_check(CONFIG, NOW + 60), 1)
            pending = m.decode(path.read_bytes())
            self.assertNotIn("backup_space", pending["samples"])
            self.assertEqual(len(pending["queue"]), 1)
            self.net.return_value = {"ok": True}
            self.assertEqual(m.locked_check(CONFIG, NOW + 120), 0)
            self.assertEqual(m.locked_check(CONFIG, NOW + 180), 0)
        events = [e for sent in self.net.call_args_list for e in sent.args[2]["events"]]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0], events[1])
        self.assertEqual((events[0]["level"], events[0]["value"]), (0, None))
        self.assertIn("停止评估", events[0]["text"])
        self.assertNotIn("可容纳", events[0]["text"])
        self.assertEqual(m.decode(path.read_bytes())["queue"], [])

    def test_stale_feed_never_clears_payment(self):
        self.simulate()
        for i in range(6):
            if i == 2:
                self.payment_count.side_effect = ValueError("sensitive")
            if i == 4:
                self.payment_count.side_effect = None
                self.payment_count.return_value = 0
            self.assertEqual(m.locked_check(CONFIG, NOW + i * 60), 0)
        events = [e for sent in self.net.call_args_list for e in sent.args[2]["events"]]
        self.assertEqual([(e["key"], e["level"]) for e in events if e["key"].startswith("payment")],
                         [("payment", 2), ("payment_feed", 2), ("payment", 0), ("payment_feed", 0)])
        self.assertNotIn("sensitive", str(events))

    def test_failed_replace_preserves_prior_queue(self):
        path = self.simulate()
        before = path.read_bytes()
        with patch.object(m.os, "replace", side_effect=OSError("full")):
            self.assertEqual(m.locked_check(CONFIG, NOW), 1)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(list(path.parent.iterdir()), [path])

    def test_full_queue_drains_before_resuming(self):
        path = self.simulate()
        state = m.initial()
        state["queue"] = [{"id": f"{i:032x}", "key": "app", "at": NOW, "level": 2,
                           "value": None} for i in range(128)]
        m.save(state)
        self.assertEqual(m.locked_check(CONFIG, NOW), 1)
        self.assertEqual(len(self.net.call_args.args[2]["events"]), 128)
        self.assertEqual(json.loads(path.read_text())["queue"], [])
        self.assertEqual(m.locked_check(CONFIG, NOW + 60), 0)

    def test_unacknowledged_empty_batch_and_heartbeat(self):
        self.simulate()
        self.net.return_value = {"ok": False}
        self.assertEqual(m.locked_check(CONFIG, NOW), 1)
        self.assertEqual(self.net.call_count, 1)
        self.net.side_effect = [{"ok": True}, TimeoutError()]
        with self.assertRaises(TimeoutError):
            m.locked_check(CONFIG, NOW + 60)
        self.assertEqual(self.net.call_args.args[2]["type"], "heartbeat")

    def test_outage_delivery_retry_recovery(self):
        path = self.simulate()
        self.assertEqual(m.locked_check(CONFIG, NOW), 0)
        self.assertEqual(self.net.call_args_list[0].args[2]["events"], [])
        self.net.side_effect = TimeoutError("SENSITIVE")
        self.assertEqual(m.locked_check(CONFIG, NOW + 60), 1)
        original = self.net.call_args.args[2]["events"]
        self.assertEqual({e["key"] for e in original}, {*m.SERVICES, "memory", "disk", "health", "backup", "payment"})
        self.assertEqual(len(json.loads(path.read_text())["queue"]), 8)
        self.healthy.return_value = True
        self.backup_ok.return_value = True
        self.containers.return_value = list(m.SERVICES)
        self.memory.return_value = 60
        self.disk.return_value = 50
        self.payment_count.return_value = 0
        self.assertEqual(m.locked_check(CONFIG, NOW + 120), 1)
        self.assertEqual(self.net.call_args.args[2]["events"], original)
        self.net.side_effect = None
        self.assertEqual(m.locked_check(CONFIG, NOW + 180), 0)
        events = self.net.call_args_list[-2].args[2]["events"]
        self.assertEqual(events[:8], original)
        self.assertEqual([e["level"] for e in events[8:]], [0] * 8)
        self.assertEqual(json.loads(path.read_text())["queue"], [])
        self.assertEqual(m.locked_check(CONFIG, NOW + 240), 0)
        self.assertEqual(self.net.call_args_list[-2].args[2]["events"], [])
        self.assertEqual([c.args[2]["type"] for c in self.net.call_args_list],
                         ["alerts", "heartbeat", "alerts", "alerts", "alerts", "heartbeat", "alerts", "heartbeat"])
        self.assertNotIn("SENSITIVE", self.log.getvalue())
        self.assertNotIn(CONFIG["alerts"]["token"], self.log.getvalue() + path.read_text())

    def test_broken_state_fails_loudly(self):
        path = self.simulate()
        with patch.object(m, "save", side_effect=OSError("full")):
            self.assertEqual(m.locked_check(CONFIG, NOW), 1)
        path.write_text('{"key":"SENSITIVE"}')
        self.assertEqual(m.locked_check(CONFIG, NOW + 1), 1)
        self.assertEqual(self.net.call_count, 2)
        for sent in self.net.call_args_list:
            self.assertEqual(sent.args[2]["events"][0]["key"], "monitor")
            self.assertNotIn("SENSITIVE", str(sent))
        self.assertIn("SENSITIVE", path.read_text())


REQUEST = m.request

if __name__ == "__main__":
    unittest.main()
