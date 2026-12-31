"""Validate an access key using only the model-list endpoint over a private TLS socket."""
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
ALLOWED = {"/v1/models": "GET"}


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
            if self.headers.get("Content-Length", "0") != "0":
                return self.reply(400)
            upstream = http.client.HTTPConnection("127.0.0.1", 3001, timeout=6)
            upstream.request("GET", "/v1/models", headers={"Authorization": auth, "Accept-Encoding": "identity"})
            response = upstream.getresponse()
            if response.status != 200:
                return self.reply(response.status if 400 <= response.status <= 599 else 502)
            # No inference calls. Never pass provider names, secrets or credits to downstream clients.
            reply = json.dumps({"object": "list", "data": [{"object": "model", "id": "auto:weiban-free"}]}).encode()
            self.reply(200, len(reply))
            self.wfile.write(reply)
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
    slots = threading.BoundedSemaphore(2)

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
