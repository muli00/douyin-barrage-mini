"""Build and optionally launch the same sidecar that Electron will ship."""
import argparse
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from urllib.request import urlopen

from websockets.sync.client import connect


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "desktop" / "resources" / "backend"
EXECUTABLE = "douyin-backend.exe" if sys.platform == "win32" else "douyin-backend"


def smoke_test(executable: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="douyin-backend-smoke-") as data:
        env = dict(os.environ, DESKTOP_BRIDGE_MODE="1", DESKTOP_BRIDGE_TOKEN="build-smoke-test",
                   DOUYIN_DATA_DIR=data, DOUYIN_WATCH_STDIN="1", WEB_HOST="127.0.0.1",
                   WS_HOST="127.0.0.1", WEB_PORT="0", WS_PORT="0", PYTHONIOENCODING="utf-8")
        with subprocess.Popen([str(executable)], cwd=data, env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, encoding="utf-8", errors="replace") as child:
            lines = queue.Queue()

            def read_output():
                for line in child.stdout:
                    print(line.rstrip(), flush=True)
                    if line.startswith("DOUYIN_BACKEND_READY "):
                        lines.put(line.split(" ", 1)[1])
                lines.put(None)

            threading.Thread(target=read_output, daemon=True).start()
            try:
                line = lines.get(timeout=45)
                if line is None:
                    raise RuntimeError("Sidecar exited before publishing its ports")
                ports = json.loads(line)
                base = f"http://127.0.0.1:{ports['web_port']}"
                with urlopen(f"{base}/api/health", timeout=5) as response:
                    health = json.load(response)
                assert health == {"ok": True, "desktop_bridge": True, **ports}, health
                with urlopen(f"{base}/", timeout=5) as response:
                    assert b"/static/app.js" in response.read()
                with connect(f"ws://127.0.0.1:{ports['web_port']}/ws/desktop-bridge",
                             additional_headers={"X-Desktop-Bridge-Token": env["DESKTOP_BRIDGE_TOKEN"]},
                             open_timeout=5, close_timeout=2), connect(
                    f"ws://127.0.0.1:{ports['ws_port']}", open_timeout=5, close_timeout=2,
                ):
                    pass
                assert all((Path(data) / name).is_file()
                           for name in ("config.json", "pitch.txt", "knowledge.txt"))
            finally:
                if child.poll() is None:
                    try:
                        child.stdin.write("shutdown\n")
                        child.stdin.flush()
                        child.wait(timeout=10)
                    except (BrokenPipeError, subprocess.TimeoutExpired):
                        child.kill()
                        child.wait()
            if child.returncode != 0:
                raise RuntimeError(f"Sidecar smoke test exit code: {child.returncode}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--smoke", action="store_true", help="launch and verify the built executable")
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists() and not (output / EXECUTABLE).is_file():
        raise SystemExit(f"Output exists and is not a sidecar directory: {output}")
    with tempfile.TemporaryDirectory(prefix="douyin-pyinstaller-") as scratch:
        build = Path(scratch)
        subprocess.run(
            [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean",
             "--distpath", str(build / "dist"), "--workpath", str(build / "work"),
             str(ROOT / "packaging" / "backend.spec")],
            cwd=ROOT, check=True,
        )
        bundle = build / "dist" / "douyin-backend"
        executable = bundle / EXECUTABLE
        if not executable.is_file() or not executable.stat().st_size or not os.access(executable, os.X_OK):
            raise RuntimeError(f"Missing or non-executable sidecar: {executable}")
        if args.smoke:
            smoke_test(executable)
        output.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".douyin-sidecar-", dir=output.parent) as staging:
            candidate = Path(staging) / "new"
            previous = Path(staging) / "previous"
            shutil.copytree(bundle, candidate, symlinks=True)
            if output.exists():
                output.rename(previous)
            try:
                candidate.rename(output)
            except OSError:
                if previous.exists():
                    previous.rename(output)
                raise
    print(f"Sidecar built at {output / EXECUTABLE}")


if __name__ == "__main__":
    main()
