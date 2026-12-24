"""Optional, offline Linux integration test with AsyncSSH and a real OpenSSH client.

Run from the repository root with a built frontend. The short-lived listener
accepts one generated client identity, grants no shell, and only connects to
the fixture's loopback port. Neither ssh-agent nor user SSH files are used.
"""

import asyncio
import base64
import http.client
import json
import os
import secrets
import socket
import sys
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

import asyncssh


LOOPBACK = "127.0.0.1"
TASKS = "/api/orchestration/tasks"


async def stop(proc):
    if proc.returncode is None:
        proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            proc.kill()
            await proc.wait()


@asynccontextmanager
async def tunnel(work, target):
    identity = asyncssh.generate_private_key("ssh-ed25519")
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    public = identity.convert_to_public()

    class Fixture(asyncssh.SSHServer):
        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, key):
            return username == "fixture" and key == public

        def connection_requested(self, host, port, *_):
            return (host, port) == (LOOPBACK, target)

    async with asyncssh.listen(LOOPBACK, 0, server_factory=Fixture,
                               server_host_keys=[host_key]) as server:
        if hasattr(server, "get_port"):
            port = server.get_port()
        else:
            # Older distro builds expose the bound asyncio.Server sockets.
            (bound,) = server.sockets
            address, port = bound.getsockname()
            assert address == LOOPBACK
        assert 0 < port <= 65535
        with socket.socket() as listener:
            listener.bind((LOOPBACK, 0))
            local = listener.getsockname()[1]
        with tempfile.TemporaryDirectory(dir=work) as folder:
            private = Path(folder) / "identity"
            trusted = Path(folder) / "known_hosts"
            private.write_bytes(identity.export_private_key("openssh"))
            private.chmod(0o600)
            trusted.write_bytes(f"[{LOOPBACK}]:{port} ".encode() + host_key.export_public_key())
            client = await asyncio.create_subprocess_exec(
                "ssh", "-F", "/dev/null", "-T", "-N", "-i", str(private), "-p", str(port),
                "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
                "-o", "ExitOnForwardFailure=yes", "-o", "StrictHostKeyChecking=yes",
                "-o", "GlobalKnownHostsFile=/dev/null", "-o", f"UserKnownHostsFile={trusted}",
                "-L", f"{LOOPBACK}:{local}:{LOOPBACK}:{target}", f"fixture@{LOOPBACK}",
                stdin=asyncio.subprocess.DEVNULL, env={"PATH": os.environ["PATH"], "HOME": folder})
            try:
                for _ in range(100):
                    if client.returncode is not None:
                        raise RuntimeError("OpenSSH exited before the forward was ready")
                    try:
                        # Never send the credential before verifying the new listener.
                        status, _ = await asyncio.to_thread(fetch, local, "/api/health")
                    except (OSError, http.client.HTTPException):
                        await asyncio.sleep(.05)
                    else:
                        assert status == 401
                        break
                else:
                    raise TimeoutError("OpenSSH forward was not ready")
                yield local
            finally:
                await stop(client)


def fetch(port, path, auth=None, data=None):
    headers = {"Content-Type": "application/json", "Connection": "close"}
    if auth:
        headers["Authorization"] = auth
    conn = http.client.HTTPConnection(LOOPBACK, port, timeout=5)
    try:
        conn.request("POST" if data else "GET", path,
                     json.dumps(data).encode() if data else None, headers)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


async def check():
    token = secrets.token_urlsafe(32)
    auth = "Basic " + base64.b64encode(("neko:" + token).encode()).decode()
    worker = await asyncio.create_subprocess_exec(
        "node", "backend/scripts/verify-worker.mjs", "--fixture",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)

    async def send(value):
        worker.stdin.write((value + "\n").encode())
        await worker.stdin.drain()

    async def event(expected):
        data = json.loads(await asyncio.wait_for(worker.stdout.readline(), 15))
        assert data["event"] == expected
        return data

    async def api(port, route, data=None):
        status, body = await asyncio.to_thread(fetch, port, route, auth, data)
        assert status == (201 if data else 200), (route, status)
        return body

    try:
        await send(token)
        ready = await event("ready")
        payload = {"command": "reply OK", "title": "SSH 断线核对",
                   "workspacePath": ready["workspacePath"], "idempotencyKey": "one",
                   "mode": "single", "singleAgent": "fixture",
                   "approvalPolicy": {"plan": "auto", "merge": "auto"}}
        with tempfile.TemporaryDirectory(prefix="neko-tunnel-") as work:
            async with tunnel(work, ready["port"]) as port:
                task = (await api(port, TASKS, payload))["task"]
                assert (await event("started"))["calls"] == 1
                print("PASS authenticated API over local OpenSSH, one running invocation")
            offline = time.monotonic()
            await send("finish")
            await asyncio.sleep(3)
            async with tunnel(work, ready["port"]) as port:
                route = TASKS + "/" + task["id"]
                result = (await api(port, route))["task"]
                assert result["id"] == task["id"]
                state = result["orchestration"]
                assert state["status"] == "completed"
                calls = state["invocations"]
                ledger = (await api(port, route + "/ledger"))["ledger"]
                assert len(calls) == len(ledger) == 1
                assert ledger[0]["invocationId"] == calls[0]["id"]
                assert (ledger[0]["inputTokens"], ledger[0]["outputTokens"]) == (15, 3)
                print("PASS new SSH tunnel after", round(1000 * (time.monotonic() - offline)),
                      "ms, same task and single ledger row, 15 input and 3 output")
            await send("restart")
            reopened = await event("ready")
            assert reopened["calls"] == 1
            async with tunnel(work, reopened["port"]) as port:
                assert (await api(port, TASKS, payload))["task"]["id"] == task["id"]
                assert (await api(port, route + "/ledger"))["ledger"] == ledger
                print("PASS worker restarted, third SSH tunnel, no replay")
        await send("close")
        worker.stdin.close()
        await worker.stdin.wait_closed()
        assert await asyncio.wait_for(worker.wait(), 10) == 0
        print("PASS worker and all three OpenSSH clients exited")
    finally:
        worker.stdin.close()
        await stop(worker)


if __name__ == "__main__":
    if not __debug__ or sys.platform != "linux" or os.geteuid() == 0:
        sys.exit("Use an unprivileged Linux account with Python assertions enabled.")
    asyncio.run(asyncio.wait_for(check(), 90))
