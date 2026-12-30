"""Synthetic test-only SMS usage. Never opens the live ledger or sends alerts."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    item = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(item)
    return item


m, sampler = module("monitor"), module("sample")
NOW = 1800000000


def request(age):
    return {"time": (NOW - age) * 1000, "id": "01234567-1234-1234-1234-123456789abc",
            "purpose": "bind", "active": False, "attempts": 1}


def sample(hour,day):
    return {"previewSms": {"hour":hour, "day":day}}


class PreviewSMS(unittest.TestCase):
    def test_counts_boundary_and_privacy(self):
        counts = sampler.sms_usage(m, [request(t) for t in [0, 3599, 3600, 86399, 86400]], NOW)
        self.assertEqual(counts, {"hour": 2, "day": 4})
        with patch.object(sampler, "scan_counts", side_effect=ValueError()), \
                patch.object(m, "container_status", return_value=[]), \
                patch.object(sampler, "preview_sms", return_value=counts), \
                patch.object(Path, "lstat", return_value=object()):
            result = sampler.sample(m, NOW)
        self.assertEqual(result["previewSms"], counts)
        for field in ("purpose", "attempts", "active", "01234567", "phone", "bind"):
            self.assertNotIn(field,json.dumps(result))

    def test_reset_uses_same_budget(self):
        entries = [dict(request(31), purpose="reset"), request(99)]
        self.assertEqual(sampler.sms_usage(m, entries, NOW), {"hour": 2, "day": 2})

    def test_reject_malformed(self):
        row = request(0)
        for bad in ({"time": True}, {"time": 0}, {"time": (NOW+10)*1000}, {"active": 2},
                    {"attempts": True}, {"attempts": 6}, {"purpose": "login2"},
                    {"raw": "unsafe"}, {"id":"private"}):
            with self.assertRaises(ValueError):
                sampler.sms_usage(m, [dict(row,**bad)],NOW)
        with self.assertRaises(ValueError):
            sampler.sms_usage(m,[row]*11,NOW)
        for invalid in [None, False, {}, sample(1,0)["previewSms"], sample(2,11)["previewSms"]]:
            self.assertEqual(m.sms_readings({"previewSms":invalid},None),{"sms_probe": (2,None)})

    def test_warn_pause_unknown_recover_no_duplicate(self):
        state=m.initial()
        def apply(data,t):
            with contextlib.redirect_stderr(io.StringIO()):
                m.observe(state,m.sms_readings(data,state),NOW+t)
            m.validate_state(state)
        self.assertEqual(m.sms_readings({},state),{})
        apply(sample(3,4),0)
        apply(sample(4,4),60)
        self.assertFalse(state["queue"])
        apply(sample(4,4),120)
        apply(sample(4,4),180)
        self.assertEqual(len(state["queue"]),1)
        apply(sample(5,5),240)
        apply(sample(5,5),300)
        self.assertEqual([v["level"] for v in state["queue"]],[1,2])
        text,n=m.wecom_text(state["queue"])
        self.assertEqual(n,2)
        self.assertIn("暂停发码",text)
        self.assertIn("5/10",text)
        self.assertNotIn("手机号",text)
        self.assertNotIn("01234567",text)
        self.assertNotIn("bind",text)
        apply({},360)
        apply({},420)
        self.assertEqual(state["samples"]["sms_budget"][0],2)
        self.assertEqual(state["samples"]["sms_probe"][0],2)
        apply(sample(0,0),480)
        apply(sample(0,0),540)
        self.assertEqual([v["level"] for v in state["queue"]],[1,2,2,0,0])

    def test_failed_stage_lookup_does_not_block_receipt_or_container_sampling(self):
        scan={"missing": 1,"review": 0,"lastReview": 0,"deviceDown":False,"deviceQueue":False}
        for error in [OSError(5, 'IO'), PermissionError(), FileNotFoundError()]:
            with patch.object(Path, "lstat", side_effect=error), \
                    patch.object(sampler,"scan_counts", return_value=scan) as receipts, \
                    patch.object(m, "container_status", return_value=["app"]) as containers:
                result=sampler.sample(m, NOW)
                receipts.assert_called_once_with(m)
                containers.assert_called_once_with()
                self.assertEqual(result['containers'],['app'])
                self.assertEqual(result['scan']['missing'],1)
                if isinstance(error,FileNotFoundError):
                    self.assertNotIn('previewSms',result)
                else:
                    self.assertIsNone(result['previewSms'])

    def test_warning_by_recent_day_total_even_without_recent_spike(self):
        for hour,day,level in [(1,7,0),(0,8,1),(0,9,1),(2,10,2),(4,5,1),(5,5,2)]:
            self.assertEqual(m.sms_readings(sample(hour,day),None)["sms_budget"],(level,day))

    def test_invalid_usage_does_not_suppress_pending_receipts(self):
        scan={"missing": 1,"review": 0,"lastReview": 0,"deviceDown":False,"deviceQueue":False}
        stamp={"containers":list(m.SERVICES),"scan":scan,"previewSms":None,"at":NOW}
        with patch.object(m,"read_sample",return_value=stamp),patch.object(m,"healthy",return_value=True), \
             patch.object(m,"timer_enabled",return_value=True),patch.object(m,"backup_ok",return_value=True), \
             patch.object(m,"disk",side_effect=OSError),patch.object(m,"memory",return_value=55):
            readings=m.collect(None,NOW,host_sample=m.load_sample(NOW))
        self.assertEqual(readings['scan_gap'],(2,1))
        self.assertEqual(readings['sms_probe'],(2,None))
        self.assertNotIn('sms_budget',readings)


if __name__=="__main__":
    unittest.main()
