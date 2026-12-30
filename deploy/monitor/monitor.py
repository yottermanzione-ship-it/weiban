"""One independent Beijing host check. No network or host probes on import."""
from __future__ import annotations

import http.client
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import re
import signal
import ssl
import stat
import subprocess
import sys
import tempfile
import time
from typing import TypedDict
import uuid

CONFIG = Path("/etc/weiban-monitor.json")
STATE = Path("/var/lib/weiban-monitor")
PAYMENT = Path("/run/weiban-payment")
SAMPLE = Path("/run/weiban-monitor-sample/host.json")
WECOM = {"type": "wecom"}
COOLDOWN = Path("/run/weiban-monitor/cooldown")
BEIJING = timezone(timedelta(hours=8))
SERVICES = ("app", "caddy", "postgres")
LEVELS = ("恢复", "警告", "严重")
LABELS = {
    "sms_budget": "测试服验证码用量接近上限，请确认是本人操作",
    "sms_probe": "测试服验证码额度无法核对，请检查测试卷及计数文件",
    "available": "系统盘可用空间不足，请留出数据库和临时文件空间",
    "inodes": "磁盘可创建的文件数快用尽，请检查小文件数量",
    "backup_timer": "每日备份已暂停，请核对暂停安排和离机备份",
    "backup_space": "剩余空间无法容纳下一份完整备份，请核对备份盘",
    "storage_probe": "无法核对文件数或备份所需空间，请检查系统盘",
    "timer_probe": "无法确认定时备份开关，请检查系统服务",
    "memory": "可用内存不足，请检查进程内存和 OOM",
    "disk": "系统盘空间不足，请检查备份和日志占用",
    "app": "应用容器异常，请检查退出原因",
    "caddy": "入口容器异常，请检查 HTTPS 入口",
    "postgres": "数据库容器异常，请检查存储和数据库日志",
    "health": "公网健康检查异常，请从异地复查 /health",
    "payment": "有收款待核对，请查看后台到账记录",
    "scan_gap": "收款、积分或会员记录不一致，请查到账记录，勿重复补发",
    "scan_review": "有收款通知待核对，尚未确认漏单",
    "scan_device": "扫码收款设备离线或监听中断，可能收不到付款通知",
    "scan_queue": "收款设备有未上传的通知，请检查网络和到账记录",
    "backup": "最近一次定时备份失败或超过 30 小时未成功，请检查备份空间",
    "backup_probe": "无法核对主机备份状态，请检查备份服务",
    "payment_feed": "漏单快照不可用，请检查对账任务和权限",
    "memory_probe": "无法读取内存，请检查 /proc",
    "disk_probe": "无法读取磁盘，请检查挂载",
    "docker_probe": "容器巡检失败，请检查 Docker 和巡检权限",
    "monitor": "巡检状态不可用，请检查磁盘、权限和状态文件",
}
RECOVERY = {
    "sms_budget": "测试服验证码用量已回到预警线以下",
    "sms_probe": "测试服验证码计数读取恢复",
    "available": "系统盘可用空间恢复", "inodes": "可用文件数恢复",
    "backup_timer": "定时备份已重新启用，请另查备份执行结果",
    "backup_space": "预计可容纳下一份备份，请以实际预检为准",
    "storage_probe": "文件数和空间检测恢复", "timer_probe": "备份开关检测恢复",
    "memory": "内存压力解除", "disk": "系统盘空间恢复",
    "health": "公网健康检查恢复", "payment": "待核对漏单已清零",
    "scan_gap": "扫码收款和入账记录核对一致",
    "scan_review": "当前没有需要提醒的收款通知",
    "scan_device": "收款设备已恢复监听或通道已停用",
    "scan_queue": "收款积压已解除或通道已停用",
    "backup": "主机备份任务已成功", "backup_probe": "备份状态读取已恢复",
    "payment_feed": "漏单快照恢复", "memory_probe": "内存巡检恢复",
    "disk_probe": "磁盘巡检恢复", "docker_probe": "容器巡检恢复",
    "monitor": "巡检状态恢复",
    **{s: s + " 容器恢复" for s in SERVICES},
}


class Event(TypedDict):
    id: str
    key: str
    level: int
    value: int | None
    at: int


class PaymentWatermark(TypedDict, total=False):
    payment_notice: list[int]
    payment_previous: int
    backup_last_success: int
    review_mark: list[int]
    gap_notice: list[int]
    scan_stable_since: int


class State(PaymentWatermark):
    v: int
    samples: dict[str, list[int]]
    queue: list[Event]


def require(ok):
    if not ok:
        raise ValueError("invalid monitor data")


def unique_object(pairs):
    obj = dict(pairs)
    require(len(pairs) == len(obj))
    return obj


def decode(data):
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object)
    require(type(obj) is dict)
    return obj


def integer(value, low=0, high=10**11):
    return type(value) is int and low <= value <= high


def check_owner(info, uid, mode, directory=False):
    require((stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode))
    require(info.st_uid == uid and stat.S_IMODE(info.st_mode) == mode)
    if not directory:
        require(info.st_nlink == 1)


def read_private(path, uid, mode, limit, parent=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        check_owner(info, uid, mode)
        require(info.st_size <= limit)
        data = stream.read(limit + 1)
        require(len(data) == info.st_size)
        return decode(data)


def payment_count(uid: int, now: int) -> int:
    directory = os.open(PAYMENT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        check_owner(os.fstat(directory), uid, 0o750, directory=True)
        obj = read_private("payment.json", uid, 0o640, 512, directory)
    finally:
        os.close(directory)
    require(set(obj) == {"v", "checkedAt", "pending"} and integer(obj["v"], 1, 1))
    require(integer(obj["checkedAt"], now - 300, now + 30))
    require(integer(obj["pending"], 0, 999999))
    return obj["pending"]


def validate_config(config):
    require(set(config) - {"lastBackupBytes", "hostSample"} == {"alerts", "heartbeat", "paymentUid"})
    require(type(config.get("hostSample", False)) is bool)
    require(not config.get("hostSample") or config["paymentUid"] is None)
    if "lastBackupBytes" in config:
        require(integer(config["lastBackupBytes"], 1, 2**53-1))
    uid = config["paymentUid"]
    require(uid is None or integer(uid, 1, 2**31 - 1))
    for key in ("alerts", "heartbeat"):
        route = config[key]
        if key == "alerts" and route == WECOM:
            continue
        if key == "heartbeat" and route is None and config["alerts"] == WECOM:
            continue
        require(type(route) is dict and set(route) == {"host", "path", "token"})
        require(re.fullmatch(r"(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}", route["host"]))
        require(re.fullmatch(r"/[A-Za-z0-9_/-]{1,200}", route["path"]))
        require(re.fullmatch(r"[A-Za-z0-9_.~-]{24,512}", route["token"]))
    if config["alerts"] != WECOM:
        require(config["alerts"]["host"] != config["heartbeat"]["host"])
        require(config["alerts"]["token"] != config["heartbeat"]["token"])
    elif config["heartbeat"] is not None:
        require(config["heartbeat"]["host"] != "qyapi.weixin.qq.com")


def request(host, path, payload=None, token=None):
    # Direct TLS only. Never forward credentials through redirects or environment proxies.
    conn = http.client.HTTPSConnection(host, timeout=5, context=ssl.create_default_context())
    try:
        if payload is None:
            conn.request("GET", path, headers={"Cache-Control": "no-cache"})
        else:
            conn.request("POST", path, json.dumps(payload, ensure_ascii=False).encode(),
                         {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        response = conn.getresponse()
        require(response.status == 200)
        data = response.read(16385)
        require(len(data) <= 16384)
        return decode(data)
    finally:
        conn.close()


def healthy():
    report = request("app.weiban.online", "/health")
    return (report["status"] == "ok" and report["role"] == "all"
            and report["checks"]["database"]["ok"] is True
            and report["checks"]["crypto"]["configured"] is True)


def container_status():
    # Fixed executable, environment, project and output. No caller-provided names.
    output = subprocess.check_output([
        "/usr/bin/docker", "ps", "--filter", "label=com.docker.compose.project=weiban-bj-prod",
        "--format", '{{.Label "com.docker.compose.service"}}|'
        '{{.Label "com.docker.compose.oneoff"}}|{{.State}}|{{.Status}}',
    ], env={"PATH": "/usr/bin:/bin", "HOME": "/root"}, cwd="/",
        timeout=5, stderr=subprocess.DEVNULL, text=True)
    running = set()
    for row in output.splitlines():
        name, oneoff, state, status = row.split("|")
        if (name in SERVICES and oneoff.lower() == "false"
                and state == "running" and "unhealthy" not in status
                and "health: starting" not in status):
            running.add(name)
    return sorted(running)


def containers():
    data = subprocess.check_output([
        "/usr/bin/sudo", "-n", "/usr/bin/python3", "-I", "-B",
        "/opt/weiban-monitor/monitor.py", "--container-status",
    ], timeout=8, stderr=subprocess.DEVNULL)
    running = json.loads(data)
    require(type(running) is list and all(s in SERVICES for s in running))
    return running


def memory():
    fields = dict(re.findall(r"^(MemAvailable|MemTotal):\s+(\d+) kB$",
                             Path("/proc/meminfo").read_text(), re.M))
    available, total = int(fields["MemAvailable"]), int(fields["MemTotal"])
    require(0 <= available <= total and total > 0)
    return 100 * available / total


def disk():
    fs = os.statvfs("/")
    used = fs.f_blocks - fs.f_bfree
    require(used >= 0 and fs.f_bavail >= 0 and used + fs.f_bavail > 0)
    return 100 * used / (used + fs.f_bavail)


def timer_enabled() -> bool:
    output = subprocess.check_output([
        "/usr/bin/systemctl", "show", "weiban-beijing-backup.timer",
        "--property=LoadState,ActiveState,UnitFileState",
    ], env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
        timeout=4, stderr=subprocess.DEVNULL, text=True)
    fields = dict(row.split("=", 1) for row in output.splitlines())
    require(fields["LoadState"] == "loaded")
    return fields["ActiveState"] == "active" and fields["UnitFileState"] == "enabled"


def capacity(fs, last_backup: int | None):
    # Reserve the application's full working floor even when the disk is large.
    require(fs.f_bavail >= 0 and fs.f_frsize > 0)
    free = fs.f_bavail * fs.f_frsize
    mib = free // (1024**2)
    used = {"available": (2 if free <= 3 * 1024**3 else 1 if free <= 6 * 1024**3 else 0, mib)}
    if fs.f_files > 0:
        require(0 <= fs.f_favail <= fs.f_files)
        remaining = fs.f_favail * 100 / fs.f_files
        used["inodes"] = (2 if remaining <= 3 else 1 if remaining <= 10 else 0, math.ceil(remaining))
    if last_backup is not None:
        require(integer(last_backup, 1, 2**53-1))
        required = last_backup * 120 // 100 + 3 * 1024**3
        used["backup_space"] = (1 if free < required else 0, max(0, (required - free + 1048575) // 1048576))
    return used


def backup_ok(now: int, history: State | None = None) -> bool | None:
    # Read only the result and completion time. A running job cannot clear an old failure.
    output = subprocess.check_output([
        "/usr/bin/systemctl", "show", "weiban-beijing-backup.service",
        "--timestamp=unix", "--property=LoadState,ActiveState,Result,ExecMainExitTimestamp",
    ], env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
        timeout=4, stderr=subprocess.DEVNULL, text=True)
    fields = dict(row.split("=", 1) for row in output.splitlines())
    require(fields["LoadState"] == "loaded")
    state = fields["ActiveState"]
    if state in ("activating", "active", "deactivating"):
        return None
    if state == "failed" or fields["Result"] != "success":
        if history is not None:
            history.pop("backup_last_success", None)
        return False
    require(state == "inactive")
    stamp = fields["ExecMainExitTimestamp"]
    if not stamp:
        # systemd forgets this field at reboot. Reuse only the original success timestamp;
        # never turn a missing observation or a manual clear into a successful backup.
        if history is None or "backup_last_success" not in history:
            raise ValueError("no prior backup observation")
        completed = history["backup_last_success"]
    else:
        require(re.fullmatch(r"@[0-9]{1,12}", stamp))
        completed = int(stamp[1:])
        require(completed <= now + 30)
        if history is not None:
            history["backup_last_success"] = completed
    require(completed <= now + 30)
    return now - completed <= 30 * 3600


def validate_scan(data):
    require(type(data) is dict and set(data) == {
        "missing", "review", "lastReview", "deviceDown", "deviceQueue"})
    require(all(integer(data[k], 0, 999999) for k in ("missing", "review")))
    require(integer(data["lastReview"], 0, 2**53-1))
    require(all(type(data[k]) is bool for k in ("deviceDown", "deviceQueue")))


def read_sample():
    fd = os.open(SAMPLE.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        check_owner(os.fstat(fd), 0, 0o750, directory=True)
        return read_private(SAMPLE.name, 0, 0o640, 2048, fd)
    finally:
        os.close(fd)


def load_sample(now):
    entry = read_sample()
    require(set(entry) - {"previewSms"} == {"at", "containers", "scan"})
    require(integer(entry["at"], now-30, now+5))
    return entry


def sms_readings(host_sample, history):
    # An absent or invalid count cannot implicitly recover a prior alert.
    enabled = "sms_probe" in (history or {}).get("samples", {})
    if "previewSms" not in host_sample and not enabled:
        return {}
    try:
        source = host_sample["previewSms"]
        require(type(source) is dict and set(source) == {"hour", "day"})
        hour, day = source["hour"], source["day"]
        require(integer(day, 0, 10) and integer(hour, 0, day))
        level = 2 if hour >= 5 or day >= 10 else 1 if hour >= 4 or day >= 8 else 0
        return {"sms_probe": (0, None), "sms_budget": (level, day)}
    except Exception:
        return {"sms_probe": (2, None)}


def collect(uid: int | None, now: int, history: State | None = None,
            last_backup: int | None = None, *, host_sample=None) -> dict[str, tuple[int, int | None]]:
    # On failed measurement omit the original key: unknown cannot clear an incident.
    readings: dict[str, tuple[int, int | None]] = {}
    try:
        free = memory()
        readings["memory"] = (2 if free <= 5 else 1 if free <= 10 else 0, math.ceil(free))
        readings["memory_probe"] = (0, None)
    except Exception:
        readings["memory_probe"] = (2, None)
    try:
        used = disk()
        readings["disk"] = (2 if used >= 90 else 1 if used >= 80 else 0, int(used))
        readings["disk_probe"] = (0, None)
    except Exception:
        readings["disk_probe"] = (2, None)
    try:
        readings.update(capacity(os.statvfs("/"), last_backup))
        readings["storage_probe"] = (0, None)
    except Exception:
        readings["storage_probe"] = (2, None)
    try:
        enabled = timer_enabled()
        readings["backup_timer"] = (0 if enabled else 1, None)
        readings["timer_probe"] = (0, None)
    except Exception:
        readings["timer_probe"] = (1, None)
    try:
        backup = backup_ok(now, history)
        if backup is not None:
            readings["backup"] = (0 if backup else 2, None)
        readings["backup_probe"] = (0, None)
    except Exception:
        readings["backup_probe"] = (2, None)
    try:
        running = containers() if host_sample is None else host_sample["containers"]
        require(type(running) is list and all(s in SERVICES for s in running))
        for name in SERVICES:
            readings[name] = (0 if name in running else 2, None)
        readings["docker_probe"] = (0, None)
    except Exception:
        readings["docker_probe"] = (2, None)
    try:
        ok = healthy()
    except Exception:
        ok = False
    readings["health"] = (0 if ok else 2, None)
    if uid is not None:
        try:
            count = payment_count(uid, now)
            readings["payment"] = (2 if count else 0, count)
            readings["payment_feed"] = (0, None)
        except Exception:
            readings["payment_feed"] = (2, None)
    if host_sample is not None:
        readings.update(sms_readings(host_sample, history))
        try:
            scan = host_sample["scan"]
            validate_scan(scan)
            readings["scan_gap"] = (2 if scan["missing"] else 0, scan["missing"])
            readings["scan_review"] = (1 if scan["review"] else 0, scan["review"])
            readings["scan_device"] = (2 if scan["deviceDown"] else 0, None)
            readings["scan_queue"] = (1 if scan["deviceQueue"] else 0, None)
            readings["payment_feed"] = (0, None)
        except Exception:
            readings["payment_feed"] = (2, None)
    return readings


def message(key: str, level: int, value: int | None) -> str:
    detail = ""
    if key == "memory":
        detail = f"（可用 {value}%）"
    if key == "disk":
        detail = f"（已用 {value}%）"
    if key == "sms_budget":
        detail = f"（24 小时已预留 {value}/10 条，非账单）"
        if level == 2:
            return "【微伴北京·严重】测试服已触发小时或全天短信上限，暂停发码" + detail
    if key == "scan_review":
        detail = f"（{value} 条）"
    if key in ("payment", "scan_gap"):
        detail = f"（{value} 笔）"
    if key == "available":
        detail = f"（可用 {value / 1024:.1f} GiB）"
    if key == "inodes":
        detail = f"（剩余 {value}%）"
    if key == "backup_space" and value is None and not level:
        return "【微伴北京·停止评估】已移除备份容量基准，空间是否足够仍需核实"
    if key == "backup_space" and level:
        detail = f"（预计还差 {value / 1024:.1f} GiB）"
    return f"【微伴北京·{LEVELS[level]}】{LABELS[key] if level else RECOVERY[key]}{detail}"


def initial() -> State:
    return {"v": 1, "samples": {}, "queue": []}


def validate_state(state):
    require(set(state) - {"payment_notice", "payment_previous", "backup_last_success",
                          "review_mark", "gap_notice", "scan_stable_since"}
            == {"v", "samples", "queue"} and integer(state["v"], 1, 1))
    for key in ("review_mark", "gap_notice"):
        if key in state:
            require(type(state[key]) is list and len(state[key]) == 3)
            require(all(integer(n, 0, 2**53-1) for n in state[key]))
    if "scan_stable_since" in state:
        require(integer(state["scan_stable_since"]))
    if "payment_previous" in state:
        require(integer(state["payment_previous"], 0, 999999))
    if "backup_last_success" in state:
        require(integer(state["backup_last_success"]))
    if "payment_notice" in state:
        count, at = state["payment_notice"]
        require(integer(count, 0, 999999) and integer(at))
    samples, queue = state["samples"], state["queue"]
    require(type(samples) is dict and set(samples) <= LABELS.keys())
    for active, previous, when in samples.values():
        require(integer(active, 0, 2) and integer(previous, 0, 2) and integer(when))
    require(type(queue) is list and len(queue) <= 128)
    for event in queue:
        require(set(event) == {"id", "key", "level", "value", "at"})
        require(re.fullmatch("[0-9a-f]{32}", event["id"]) and integer(event["at"]))
        require(event["key"] in LABELS and integer(event["level"], 0, 2))
        limit = {"disk": 100, "memory": 100, "payment": 999999, "inodes": 100,
                 "sms_budget": 10,
                 "scan_gap": 999999, "scan_review": 999999,
                 "available": 2**53-1, "backup_space": 2**53-1}.get(event["key"])
        if event["key"] == "backup_space" and event["level"] == 0 and event["value"] is None:
            continue  # The operator removed the basis. No space measurement is implied.
        require(integer(event["value"], 0, limit) if limit else event["value"] is None)


def observe(state: State, readings: dict[str, tuple[int, int | None]], now: int, *, last_review=0):
    samples = state["samples"]
    # Never infer that a phone recovered from missing, stale or failed samples.
    if "scan_device" not in readings or readings["scan_device"][0] != 0:
        state.pop("scan_stable_since", None)
    # Discard streaks on an unknown reading but retain already open incidents.
    for key in samples.keys() - readings.keys():
        active = samples[key][0]
        samples[key] = [active, active, 0]
    for key, (level, value) in readings.items():
        active, previous, when = samples.get(key, [0, 0, 0])
        if when and 0 <= now - when < 30:
            continue
        # Keep an existing device incident open through short reconnects. This does
        # not delay the first alert, queued receipts, or new reconciliation gaps.
        if key == "scan_device":
            if active and not level:
                # The timer runs minutely. Permit scheduling jitter, never a skipped tick.
                if previous or not when or not 30 <= now - when <= 90 or now // 60 > when // 60 + 1:
                    state["scan_stable_since"] = now
                since = state.setdefault("scan_stable_since", now)
                if since > now:
                    state["scan_stable_since"] = now
                if now - state["scan_stable_since"] < 15 * 60:
                    samples[key] = [active, 0, now]
                    continue
            state.pop("scan_stable_since", None)
        tracking = {"scan_review": "review_mark", "scan_gap": "gap_notice"}.get(key)
        if tracking:
            metric = last_review if key == "scan_review" else value
            require(integer(metric, 0, 2**53-1))
            mark, last, seen = state.get(tracking, [0, 0, 0])
            state[tracking] = [mark, last, metric]
        if when and 30 <= now - when <= 180:
            # Two successive breaches of the same boundary; 89%,91% still warns.
            target = active
            if min(previous, level) > active:
                target = min(previous, level)
            elif previous == level < active:
                target = level
            notify = target != active
            if tracking:
                # A new unmatched receipt must remain visible even when an older one
                # was resolved in the same minute. Only confirmed increases are repeated.
                if target and level == previous == target:
                    notify |= (min(metric, seen) > mark and now-last >= 300)
                    notify |= key == "scan_gap" and now-last >= 21600
                    if max(metric, seen) < mark:
                        state[tracking][0] = max(metric, seen)
                if notify:
                    state[tracking][:2] = [metric, now]
            if key == "payment" and value is not None:
                baseline, last = state.get("payment_notice", [0, 0])
                if target == 2 and previous == level == 2:
                    # A permanently open case must not silence subsequent paid orders.
                    previous_count = state.get("payment_previous", baseline)
                    stable = min(previous_count, value)
                    notify |= (stable > baseline and now - last >= 300) or now - last >= 21600
                    if max(previous_count, value) < baseline:
                        state["payment_notice"] = [max(previous_count, value), last]
                if notify:
                    state["payment_notice"] = [value, now]
            if notify:
                event: Event = {"id": uuid.uuid4().hex, "key": key, "level": target,
                                "value": value, "at": now}
                state["queue"].append(event)
                print(message(key, target, value), file=sys.stderr)
                active = target
        if key == "payment" and value is not None:
            state["payment_previous"] = value
        samples[key] = [active, level, now]


def sync_directory():
    directory = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def save(state: State):
    validate_state(state)
    with tempfile.NamedTemporaryFile(dir=STATE, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(json.dumps(state).encode())
            stream.flush()
            os.fsync(stream.fileno())
        except Exception:
            stream.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, STATE / "state.json")
        sync_directory()
    finally:
        tmp.unlink(missing_ok=True)


def check_mount(meta, file_meta, uid, gid, readonly):
    # systemd 255 uses root:root POSIX ACLs, reported as 0550/0440 on the
    # read-only private credentials mount. Never accept an ordinary shared file.
    require(readonly and stat.S_ISDIR(meta.st_mode) and meta.st_uid in (0, uid))
    require(meta.st_gid in (0, gid) and stat.S_IMODE(meta.st_mode) in (0o500, 0o550))
    require(stat.S_ISREG(file_meta.st_mode) and file_meta.st_uid in (0, uid))
    require(file_meta.st_gid in (0, gid) and file_meta.st_nlink == 1)
    require(stat.S_IMODE(file_meta.st_mode) in (0o400, 0o440) and file_meta.st_size <= 64)


def credential():
    path = Path(os.environ["CREDENTIALS_DIRECTORY"])
    require(path.parent == Path("/run/credentials") and path.name not in ("", ".", ".."))
    root = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open("wecom", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
        with os.fdopen(fd, "rb") as f:
            check_mount(os.fstat(root), os.fstat(fd), os.geteuid(), os.getegid(),
                        bool(os.fstatvfs(root).f_flag & os.ST_RDONLY))
            key = f.read(65).rstrip(b"\r\n")
    finally:
        os.close(root)
    require(re.fullmatch(rb"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", key))
    return key.decode("ascii")


def wecom_text(events):
    lines = ["微伴 · 北京服务器（北京时间）"]
    for event in events:
        when = datetime.fromtimestamp(event["at"], BEIJING).strftime("%m-%d %H:%M")
        body = message(event["key"], event["level"], event["value"]).replace("【微伴北京·", "【", 1)
        line = when + " " + body
        if len("\n".join([*lines, line]).encode("utf-8")) > 1850:
            break
        lines.append(line)
    require(len(lines) > 1)
    return "\n".join(lines), len(lines)-1


def wecom_send(events):
    content, count = wecom_text(events)
    data = json.dumps({"msgtype": "text", "text": {"content": content}},
                      ensure_ascii=False).encode("utf-8")
    # This is the only destination. Never include the URL in logs, bearer headers or errors.
    client = http.client.HTTPSConnection("qyapi.weixin.qq.com", timeout=5,
                                         context=ssl.create_default_context())
    try:
        client.request("POST", "/cgi-bin/webhook/send?key=" + credential(), data,
                       {"Content-Type": "application/json; charset=utf-8"})
        response = client.getresponse()
        require(response.status == 200)
        raw = response.read(16385)
        require(len(raw) <= 16384)
        code = decode(raw).get("errcode")
        require(type(code) is int and code == 0)
        return count
    finally:
        client.close()


class AcceptedButNotSaved(Exception):
    pass


def deliver_wecom(state):
    # Each chunk is persisted separately, so a broken second chunk cannot replay the first.
    for _ in range(3):
        if not state["queue"]:
            return True
        count = wecom_send(state["queue"])
        require(integer(count, 1, len(state["queue"])))
        del state["queue"][:count]
        try:
            save(state)
        except Exception:
            raise AcceptedButNotSaved() from None
        print(f"企业微信已接受 {count} 条巡检变化", file=sys.stderr)
    return not state["queue"]


def post(route, kind, events, now):
    payload = {"type": kind, "sentAt": now, "events": [
        {**event, "text": message(event["key"], event["level"], event["value"])}
        for event in events
    ]}
    response = request(route["host"], route["path"], payload, route["token"])
    require(response.get("ok") is True)


def emergency(route, now):
    # No writable state. Stable within a 15-minute bucket, with receiver-side expiry.
    print(message("monitor", 2, None), file=sys.stderr)
    event = {"id": f"{now // 900:032x}", "key": "monitor", "level": 2,
             "value": None, "at": now // 900 * 900}
    if route == WECOM:
        # Keep the emergency cooldown separate from the possibly broken state disk.
        marker = COOLDOWN
        try:
            if 0 <= now - marker.lstat().st_mtime < 900:
                return
        except OSError:
            pass
        wecom_send([event])
        try:
            marker.touch(mode=0o600)
        except OSError:
            print("紧急告警冷却记录不可写，后续可能重复通知", file=sys.stderr)
    else:
        post(route, "alerts", [event], now)


def run_once(config, now):
    route = config["alerts"]
    import fcntl
    try:
        check_owner(STATE.lstat(), os.geteuid(), 0o700, directory=True)
        lock = os.open(STATE, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    except (OSError, ValueError):
        emergency(route, now)
        return 1
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return locked_check(config, now)
    finally:
        os.close(lock)


def locked_check(config, now):
    route = config["alerts"]
    try:
        state = read_private(STATE / "state.json", os.geteuid(), 0o600, 65536)
        validate_state(state)
        # Leave room for a complete sample. A full queue must still be drainable.
        full = len(state["queue"]) > 128 - len(LABELS)
        if not full:
            if "lastBackupBytes" not in config:
                # Deliberate deactivation, unlike an unknown statvfs reading.
                previous = state["samples"].pop("backup_space", None)
                if previous and previous[0]:
                    state["queue"].append({"id": uuid.uuid4().hex, "key": "backup_space",
                                           "level": 0, "value": None, "at": now})
                    print(message("backup_space", 0, None), file=sys.stderr)
            sample = None
            if config.get("hostSample"):
                try:
                    sample = load_sample(now)
                except Exception:
                    sample = {}
            readings = collect(config["paymentUid"], now, state, config.get("lastBackupBytes"),
                               host_sample=sample)
            stamp = sample["scan"]["lastReview"] if "scan_review" in readings else 0
            observe(state, readings, now, last_review=stamp)
            save(state)
    except Exception:
        emergency(route, now)
        return 1

    # Write-ahead queue. Empty batches check credentials even on quiet days.
    try:
        if route == WECOM:
            if not state["queue"]:
                credential()  # Validate local mount and key syntax without sending an empty post.
            if not deliver_wecom(state):
                return 1
        else:
            post(route, "alerts", state["queue"], now)
    except AcceptedButNotSaved:
        print("企业微信已接收，保存确认失败，旧提醒可能重发", file=sys.stderr)
        emergency(route, now)
        return 1
    except Exception:
        print("【微伴北京】告警通道未确认，保留队列，下轮重试，暂停心跳", file=sys.stderr)
        return 1
    if state["queue"]:
        state["queue"].clear()
        try:
            save(state)
        except Exception:
            emergency(route, now)
            return 1
    if full:
        print("【微伴北京】已补发积压队列，下轮继续巡检", file=sys.stderr)
        return 1
    if config["heartbeat"] is not None:
        post(config["heartbeat"], "heartbeat", [], now)
    return 0


def main(args):
    if args == ["--container-status"] and os.geteuid() == 0:
        print(json.dumps(container_status()))
        return 0
    if args not in (["--once"], ["--init"], ["--inspect"]):
        print("Linux 下可使用 --init、--inspect 或 --once。离线测试见 docs/ops/host-monitor.md。",
              file=sys.stderr)
        return 2
    require(sys.platform == "linux" and os.geteuid() != 0)
    os.umask(0o077)
    if args == ["--init"]:
        check_owner(STATE.lstat(), os.geteuid(), 0o700, directory=True)
        with (STATE / "state.json").open("x") as stream:
            json.dump(initial(), stream)
        return 0
    signal.alarm(45)
    config = read_private(CONFIG, 0, 0o640, 8192)
    validate_config(config)
    require(config["paymentUid"] != os.geteuid())
    now = int(time.time())
    if args == ["--inspect"]:
        if config["alerts"] == WECOM:
            credential()
        host = load_sample(now) if config.get("hostSample") else None
        readings = collect(config["paymentUid"], now, last_backup=config.get("lastBackupBytes"),
                           host_sample=host)
        print(json.dumps(readings, sort_keys=True))
        return 0
    return run_once(config, now)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        # Never log untrusted response bodies, URLs, credentials or payment data.
        print("【微伴北京】巡检未完成，请检查配置、权限和心跳接收端", file=sys.stderr)
        sys.exit(1)
