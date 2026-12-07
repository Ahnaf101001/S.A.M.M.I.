"""S.A.M.M.I. local neural text-to-speech worker (Kokoro-82M via kokoro-onnx, CPU — keeps the GPU cool).

HTTP API (127.0.0.1 only):
  GET  /health                -> {"ok", "ready", "voices": [...], "error"}
  POST /speak  {"text", "voice", "speed"}  -> audio/wav
       voice may be a single id ("af_bella") or a blend ("af_bella:60,af_nicole:40")
  POST /shutdown
Model files (~200 MB: fp16 model is ~3.5x faster than real time on CPU; int8 is slower) are downloaded on first start into --models-dir.
"""
import argparse
import io
import json
import os
import sys
import threading
import time
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
FILES = {"model": "kokoro-v1.0.fp16.onnx", "voices": "voices-v1.0.bin"}
STATE = {"k": None, "ready": False, "error": None, "voices": []}
LOCK = threading.Lock()
STYLE_CACHE = {}


def fetch(models_dir: str):
    os.makedirs(models_dir, exist_ok=True)
    out = {}
    for key, name in FILES.items():
        p = os.path.join(models_dir, name)
        if not os.path.exists(p) or os.path.getsize(p) < 1_000_000:
            print(f"[tts] downloading {name} ...", flush=True)
            tmp = p + ".part"
            urllib.request.urlretrieve(BASE + name, tmp)
            os.replace(tmp, p)
        out[key] = p
    return out


def load(models_dir: str):
    try:
        f = fetch(models_dir)
        from kokoro_onnx import Kokoro
        k = Kokoro(f["model"], f["voices"])
        STATE.update(k=k, voices=sorted(k.get_voices()))
        synth("Ready.", "af_bella", 1.0)  # warm-up
        STATE["ready"] = True
        print("[tts] kokoro ready", flush=True)
    except Exception as e:  # pragma: no cover
        STATE["error"] = str(e)
        print(f"[tts] load failed: {e}", flush=True)


def style(spec: str):
    """'af_bella' or 'af_bella:60,af_nicole:40' -> style vector (weighted blend)."""
    if spec in STYLE_CACHE:
        return STYLE_CACHE[spec]
    k = STATE["k"]
    parts = []
    for item in (spec or "af_bella").split(","):
        name, _, w = item.strip().partition(":")
        if name in STATE["voices"]:
            parts.append((name, float(w or 1)))
    if not parts:
        parts = [("af_bella", 1.0)]
    total = sum(w for _, w in parts) or 1.0
    vec = sum(k.get_voice_style(n) * (w / total) for n, w in parts)
    STYLE_CACHE[spec] = vec
    return vec


def synth(text: str, voice: str, speed: float) -> bytes:
    import numpy as np
    with LOCK:
        samples, sr = STATE["k"].create(text, voice=style(voice), speed=max(0.5, min(1.6, speed)), lang="en-us", sentence_pause=0.32, clause_pause=0.14)
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode("utf-8"), "application/json")

    def do_GET(self):
        if self.path.startswith("/health"):
            return self._json(200, {"ok": True, "ready": STATE["ready"], "voices": STATE["voices"], "error": STATE["error"]})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/shutdown":
            self._json(200, {"ok": True})
            threading.Thread(target=lambda: (time.sleep(0.2), os._exit(0)), daemon=True).start()
            return
        if self.path != "/speak":
            return self._json(404, {"error": "not found"})
        if not STATE["ready"]:
            return self._json(503, {"error": STATE["error"] or "loading"})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            t0 = time.time()
            wav = synth(str(req.get("text", ""))[:2000], str(req.get("voice", "af_bella")), float(req.get("speed", 1.0)))
            print(f"[tts] {len(req.get('text', ''))} chars in {int((time.time() - t0) * 1000)} ms", flush=True)
            self._send(200, wav, "audio/wav")
        except Exception as e:
            self._json(500, {"error": str(e)})


def watch_parent(ppid: int):
    import ctypes
    k = ctypes.windll.kernel32
    h = k.OpenProcess(0x00100000, False, ppid)
    if h:
        k.WaitForSingleObject(h, 0xFFFFFFFF)
    os._exit(0)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=47827)
    ap.add_argument("--parent", type=int, default=0)
    ap.add_argument("--models-dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "kokoro"))
    a = ap.parse_args()
    if a.parent and sys.platform == "win32":
        threading.Thread(target=watch_parent, args=(a.parent,), daemon=True).start()
    threading.Thread(target=load, args=(a.models_dir,), daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    print(f"[tts] listening on 127.0.0.1:{a.port}", flush=True)
    srv.serve_forever()
