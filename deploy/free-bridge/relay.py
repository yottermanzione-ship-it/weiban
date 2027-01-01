"""Weiban-only transport. Accept TLS on a systemd Unix socket, no TCP listener."""
from __future__ import annotations

import http.client
import http.server
import json
import os
import re
import socket
import socketserver
import ssl
import struct
import threading
from pathlib import Path

HOST = "free.weiban.internal"
MODEL = "auto:weiban-free"
ENGINES = {"parallel-search", "keenable-search"}
LIMIT = 18 * 1024 * 1024
ALLOWED = {"/v1/models": "GET", "/v1/search": "POST", "/v1/chat/completions": "POST"}


def validate(path: str, payload: dict) -> bool:
    if not isinstance(payload, dict):
        return False
    if path == "/v1/search":
        return (set(payload) == {"query", "max_results", "engine", "topic", "include_answer"}
                and payload["engine"] in ENGINES and payload["topic"] in ("general", "news")
                and payload["include_answer"] is False
                and type(payload["max_results"]) is int and 1 <= payload["max_results"] <= 10
                and isinstance(payload["query"], str) and 1 <= len(payload["query"].strip()) <= 128)
    if path != "/v1/chat/completions":
        return False
    if (payload.keys() - {"model", "messages", "stream", "temperature", "max_tokens",
                         "reasoning_effort", "response_format"}
            or payload.get("model") != MODEL or payload.get("stream") is not True
            or payload.get("reasoning_effort") != "none"
            or payload.get("response_format") not in (None, {"type":"json_object"})
            or type(payload.get("max_tokens")) is not int or not 1 <= payload["max_tokens"] <= 4096):
        return False
    messages = payload.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= 1000:
        return False
    pictures = 0
    for i, msg in enumerate(messages):
        if not isinstance(msg, dict) or set(msg) != {"role", "content"}:
            return False
        if msg["role"] not in (("system", "assistant", "user") if i == 0 else ("assistant", "user")):
            return False
        content = msg["content"]
        if isinstance(content, str):
            continue
        if msg["role"] != "user" or not isinstance(content, list) or not content:
            return False
        for item in content:
            if not isinstance(item, dict):
                return False
            if (set(item) == {"type", "text"} and item["type"] == "text"
                    and isinstance(item["text"], str)):
                continue
            if (set(item) != {"type", "image_url"} or item["type"] != "image_url"
                    or not isinstance(item["image_url"], dict) or set(item["image_url"]) != {"url"}):
                return False
            url = item["image_url"]["url"]
            if not isinstance(url, str) or not re.fullmatch(
                    r"data:image/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*", url):
                return False
            pictures += 1
    return pictures <= 4


class Relay(http.server.BaseHTTPRequestHandler):
    timeout = 12
    server_version = "relay"
    sys_version = ""
    started = False

    def log_message(self, *args):
        pass

    def reply(self, status, length=0, mime="application/json"):
        self.started = True
        self.send_response_only(status)
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", mime)
        self.send_header("Connection", "close")
        self.end_headers()

    def exchange(self):
        self.close_connection = True
        upstream = None
        try:
            if (self.headers.get("Host") != HOST or self.command != ALLOWED.get(self.path)
                    or self.headers.get("Transfer-Encoding") or self.headers.get("Expect")
                    or any(len(self.headers.get_all(k, [])) > 1 for k in
                           ("Authorization", "X-Session-Id", "Idempotency-Key", "Content-Length", "Host"))):
                return self.reply(403)
            auth = self.headers.get("Authorization", "")
            if not re.fullmatch(r"Bearer freellmapi-[a-zA-Z0-9._~-]{8,480}", auth):
                return self.reply(401)
            headers = {"Authorization": auth, "Accept-Encoding": "identity"}
            length = int(self.headers.get("Content-Length", "0"))
            body = None
            if self.command == "POST":
                if not 0 < length <= LIMIT or self.headers.get_content_type() != "application/json":
                    return self.reply(400)
                data = self.rfile.read(length)
                payload = json.loads(data)
                if len(data) != length or not validate(self.path, payload):
                    return self.reply(400)
                body = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
                headers["Content-Type"] = "application/json"
                if self.path == "/v1/chat/completions":
                    session = self.headers.get("X-Session-Id", "")
                    key = self.headers.get("Idempotency-Key", "")
                    if not re.fullmatch("[0-9a-f]{64}", session) or not re.fullmatch(
                            r"gateway:[0-9a-f-]{36}:attempt:[0-9]{1,3}", key):
                        return self.reply(400)
                    headers.update({"X-Session-Id": session, "Idempotency-Key": key})
            elif length != 0:
                return self.reply(400)
            upstream = http.client.HTTPConnection("127.0.0.1", 3001, timeout=125 if self.path == "/v1/chat/completions" else 6)
            upstream.request(self.command, self.path, body, headers)
            response = upstream.getresponse()
            if response.status != 200:
                return self.reply(response.status if 400 <= response.status <= 599 else 502)
            if self.path == "/v1/models":
                # The routing pool need not reveal individual upstream account/model names.
                reply = json.dumps({"object": "list", "data": [{"object": "model", "id": MODEL}]}).encode()
                self.reply(200, len(reply))
                self.wfile.write(reply)
                return
            mime = response.headers.get_content_type()
            if mime not in ("application/json", "text/event-stream"):
                return self.reply(502)
            self.reply(200, None, mime)
            remaining = 8 * 1024 * 1024
            while chunk := response.read1(32768):
                remaining -= len(chunk)
                if remaining < 0:
                    return
                self.wfile.write(chunk)
        except (ValueError, TypeError, KeyError, RecursionError):
            if not self.started:
                self.reply(400)
        except Exception:
            if not self.started:
                self.reply(502)
        finally:
            if upstream:
                upstream.close()

    do_GET = do_POST = exchange


# Some development hosts lack UnixStreamServer; allow validation tests but never use TCP.
class LocalServer(socketserver.ThreadingMixIn, getattr(socketserver, "UnixStreamServer", socketserver.BaseServer)):
    daemon_threads = True
    context: ssl.SSLContext
    slots = threading.BoundedSemaphore(6)

    def verify_request(self, request, client_address):
        _, uid, _ = struct.unpack("3i", request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        return uid == 1000 and self.slots.acquire(blocking=False)

    def finish_request(self, request, client_address):
        try:
            request.settimeout(8)
            with self.context.wrap_socket(request, server_side=True) as secured:
                self.RequestHandlerClass(secured, ("local", 0), self)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        pass  # Never log a request, header, body, URL or exception.


def main():
    if not hasattr(socketserver, "UnixStreamServer"):
        raise RuntimeError("Unix sockets required")
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise RuntimeError("one private socket required")
    root = Path(os.environ["CREDENTIALS_DIRECTORY"])
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(root / "server.crt", root / "server.key")
    with LocalServer("", Relay, bind_and_activate=False) as server:
        server.socket.close()
        server.socket = socket.socket(fileno=3)
        if server.socket.family != socket.AF_UNIX:
            raise RuntimeError("refusing TCP listener")
        server.context = ctx
        server.serve_forever()


if __name__ == "__main__":
    main()
