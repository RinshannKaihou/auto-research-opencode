"""Isolated real OpenCode V2 host smoke test for the refactored unified TS/Bun plugin.

Starts a private OpenCode server with empty XDG dirs, loads this repo's `plugin/`,
and exercises real `/api/rpc/auto-research/*` endpoints (`command`, `session`, `board`)
plus verifies `.research/ledger.sqlite3` creation without touching user data or models.
"""
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from uuid import uuid4


def request(base, path, password, payload=None, directory=None):
    data = json.dumps(payload).encode() if payload is not None else None
    auth = base64.b64encode(f"opencode:{password}".encode()).decode()
    headers = {"Authorization": f"Basic {auth}"}
    if directory:
        headers["x-opencode-directory"] = str(directory)
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8", errors="ignore")


def main():
    opencode_bin = sys.argv[1] if len(sys.argv) > 1 else "opencode"
    ver_proc = subprocess.run([opencode_bin, "--version"], capture_output=True, text=True)
    host_version = (ver_proc.stdout or ver_proc.stderr or "").strip().splitlines()[0] if (ver_proc.stdout or ver_proc.stderr) else "unknown"
    plugin_dir = (Path(__file__).resolve().parents[1] / "plugin").resolve()
    with tempfile.TemporaryDirectory(prefix="ari-v1-smoke-") as tmp:
        root = Path(tmp)
        workspace = root / "project"
        workspace.mkdir()
        env = os.environ.copy()
        for name in ("DATA", "CONFIG", "STATE", "CACHE"):
            d = root / name.lower()
            d.mkdir()
            env[f"XDG_{name}_HOME"] = str(d)
        password = uuid4().hex
        env["OPENCODE_SERVER_PASSWORD"] = password
        env["OPENCODE_DISABLE_MODELS_FETCH"] = "1"
        cfg_dir = root / "config" / "opencode"
        cfg_dir.mkdir()
        reg_path = str(root / "registry-v1.sqlite3")
        (cfg_dir / "opencode.jsonc").write_text(
            json.dumps({"plugins": [{"package": str(plugin_dir), "options": {"registryPath": reg_path}}]})
        )

        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        base = f"http://127.0.0.1:{port}"
        with (root / "server.log").open("w+") as log:
            proc = subprocess.Popen(
                [opencode_bin, "serve", "--hostname", "127.0.0.1", "--port", str(port)],
                cwd=workspace,
                env=env,
                stdout=log,
                stderr=log,
            )
            try:
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    st, _ = (0, None)
                    try:
                        st, _ = request(base, "/api/session/active", password)
                    except Exception:
                        pass
                    if st == 200:
                        break
                    if proc.poll() is not None:
                        raise RuntimeError("Isolated OpenCode server exited early")
                    time.sleep(0.1)

                sid = f"ses_smoke_{uuid4().hex}"
                st_create, _ = request(
                    base,
                    "/api/session",
                    password,
                    {"id": sid, "title": "v1 smoke", "location": {"directory": str(workspace)}},
                    directory=workspace,
                )
                assert st_create == 200, f"session create failed: {st_create}"

                # Wait briefly for RPC endpoint to register on this workspace.
                rpc_deadline = time.monotonic() + 10
                init_res = None
                while time.monotonic() < rpc_deadline:
                    st_rpc, body = request(
                        base,
                        "/api/rpc/auto-research/command",
                        password,
                        {"input": {"action": "init", "sessionID": sid, "directory": str(workspace), "args": {"goal": "Smoke test goal"}}},
                        directory=workspace,
                    )
                    if st_rpc == 200:
                        init_res = body
                        break
                    time.sleep(0.2)
                if init_res is None:
                    for lf in sorted((root / "data").rglob("*.log")):
                        print(f"--- {lf} ---\n{lf.read_text(errors='ignore')[-2500:]}")
                    raise RuntimeError("auto-research RPC did not become ready")

                st_b, budget_res = request(
                    base,
                    "/api/rpc/auto-research/command",
                    password,
                    {"input": {"action": "budget", "sessionID": sid, "directory": str(workspace), "args": {"limit": "turns", "value": "15", "reason": "smoke"}}},
                    directory=workspace,
                )
                st_s, sess_res = request(
                    base,
                    "/api/rpc/auto-research/session",
                    password,
                    {"input": {"sessionID": sid}},
                    directory=workspace,
                )
                st_ov, ov_res = request(
                    base,
                    "/api/rpc/auto-research/board",
                    password,
                    {"input": {"view": "overview", "sessionID": sid, "directory": str(workspace)}},
                    directory=workspace,
                )

                sess_data = sess_res.get("output") or sess_res.get("data") or sess_res
                ov_data = ov_res.get("output") or ov_res.get("data") or ov_res
                ledger_exists = (workspace / ".research" / "ledger.sqlite3").exists()
                result = {
                    "ok": True,
                    "host_version": host_version,
                    "init_status": 200,
                    "budget_status": st_b,
                    "session_status": st_s,
                    "overview_status": st_ov,
                    "ledger_exists": ledger_exists,
                    "session_role": sess_data.get("role"),
                    "overview_goal": (ov_data.get("project") or {}).get("goal"),
                    "budget_turns": (ov_data.get("budget") or {}).get("maxTurns"),
                }
                print("HOST_SMOKE_RESULT:", json.dumps(result, ensure_ascii=False))
                assert ledger_exists, "ledger.sqlite3 was not created"
                assert result["session_role"] == "main", f"unexpected session response: {sess_res}"
                assert result["overview_goal"] == "Smoke test goal", f"unexpected overview: {ov_res}"
                assert result["budget_turns"] == 15, f"unexpected budget: {ov_res}"
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    main()
