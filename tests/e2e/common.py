"""Utilidades compartidas por las pruebas E2E."""
import os
import shutil
import socket
import subprocess
import time
import traceback

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PDFS = os.path.join(ROOT, "tests", "fixtures", "pdfs")
SHOTS = os.path.join(ROOT, "tests", "e2e", "screenshots")


class Results:
    def __init__(self):
        self.items = []

    def check(self, name, fn):
        t0 = time.time()
        try:
            info = fn()
            self.items.append((name, True, info or f"{(time.time() - t0) * 1000:.0f} ms"))
            print(f"  ✔ {name}" + (f"  [{info}]" if info else ""))
        except Exception as exc:  # noqa: BLE001
            msg = (str(exc) or type(exc).__name__).splitlines()[0][:300]
            self.items.append((name, False, msg))
            print(f"  ✘ {name}\n    {msg}")
            traceback.print_exc(limit=2)

    def skip(self, name, reason):
        self.items.append((name, None, reason))
        print(f"  – {name} (no ejecutada: {reason})")

    def write(self, path, title):
        ok = sum(1 for _, p, _ in self.items if p)
        fail = sum(1 for _, p, _ in self.items if p is False)
        skipped = sum(1 for _, p, _ in self.items if p is None)
        with open(path, "w", encoding="utf-8") as f:
            f.write(f"# {title}: {ok} PASS, {fail} FAIL, {skipped} NO EJECUTADAS\n")
            for name, passed, info in self.items:
                tag = "PASS" if passed else ("SKIP" if passed is None else "FAIL")
                f.write(f"{tag} | {name} | {info}\n")
        print(f"\n{title}: {ok}/{ok + fail} superadas" + (f", {skipped} no ejecutadas" if skipped else ""))
        return fail == 0


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(root, port):
    proc = subprocess.Popen(["node", os.path.join(root, "server.mjs"), str(port)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    for _ in range(50):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return proc
        except OSError:
            time.sleep(0.1)
    return proc


def find_chrome(arg=None):
    return arg or shutil.which("google-chrome") or shutil.which("chromium")


def pdf(name):
    return os.path.join(PDFS, name)


def totp(secret_b32, t=None, step=30, digits=6):
    """TOTP RFC 6238 (independiente de la implementación JS del simulador)."""
    import base64, hmac, hashlib, struct
    t = time.time() if t is None else t
    key = base64.b32decode(secret_b32 + "=" * (-len(secret_b32) % 8))
    msg = struct.pack(">Q", int(t // step))
    h = hmac.new(key, msg, hashlib.sha1).digest()
    o = h[-1] & 0x0F
    return str((struct.unpack(">I", h[o:o + 4])[0] & 0x7FFFFFFF) % 10 ** digits).zfill(digits)


def start_mock(port, *extra):
    proc = subprocess.Popen(["node", os.path.join(ROOT, "tests", "mock-aws", "server.mjs"), str(port), *extra],
                            stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    for _ in range(50):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return proc
        except OSError:
            time.sleep(0.1)
    return proc
