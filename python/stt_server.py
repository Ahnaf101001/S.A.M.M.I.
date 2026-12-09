"""S.A.M.M.I. local speech-to-text worker (faster-whisper).

HTTP API (127.0.0.1 only):
  GET  /health                      -> {"ok": true, "model": "...", "device": "cuda|cpu", "ready": bool}
  POST /transcribe?lang=auto|en|bn  -> body: 16 kHz mono WAV bytes -> {"text", "language", "prob", "ms"}
  POST /shutdown                    -> stops the worker
"""
import argparse
import io
import math
import re
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# Make pip-installed NVIDIA runtime DLLs (cublas / cudnn wheels) discoverable on Windows.
try:
    import site
    for sp in site.getsitepackages():
        for sub in ("nvidia/cublas/bin", "nvidia/cudnn/bin", "nvidia/cuda_runtime/bin"):
            d = os.path.join(sp, sub)
            if os.path.isdir(d):
                os.add_dll_directory(d)
                os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
except Exception:
    pass

from faster_whisper import WhisperModel  # noqa: E402

STATE = {"model": None, "device": None, "ready": False, "error": None, "name": None}
LOCK = threading.Lock()


def load_model(name: str, device_pref: str, models_dir: str):
    tries = [("cuda", "int8_float16"), ("cpu", "int8")] if device_pref in ("auto", "cuda") else [("cpu", "int8")]
    last = None
    for device, ctype in tries:
        try:
            m = WhisperModel(name, device=device, compute_type=ctype, download_root=models_dir)
            # smoke test: 0.5 s of silence exercises the full kernel path (fails fast if cuDNN/cuBLAS missing)
            import numpy as np
            list(m.transcribe(np.zeros(8000, dtype="float32"), language="en", beam_size=1)[0])
            STATE.update(model=m, device=device, ready=True, name=name, error=None)
            print(f"[stt] model {name} ready on {device}/{ctype}", flush=True)
            return
        except Exception as e:  # pragma: no cover
            last = e
            print(f"[stt] {device} failed: {e}", flush=True)
    STATE["error"] = str(last)


def transcribe(wav: bytes, lang: str, hint: str = ""):
    m = STATE["model"]
    t0 = time.time()
    language = None if lang in ("", "auto") else lang
    prob = 1.0
    with LOCK:
        if language is None:
            # Restrict auto-detect to English vs Bangla (Hindi/Urdu are common false positives for Bangla speech).
            probs = None
            if hasattr(m, "detect_language"):
                res = m.detect_language(audio=decode(wav))  # (lang, prob, [(lang, prob), ...])
                probs = res[-1] if isinstance(res, tuple) else None
            if probs:
                p = dict(probs)
                bn = p.get("bn", 0) + 0.5 * (p.get("hi", 0) + p.get("ur", 0) + p.get("as", 0))
                en = p.get("en", 0)
                language, prob = ("bn", bn) if bn > en else ("en", en)
        segments, info = m.transcribe(io.BytesIO(wav), language=language, beam_size=3, vad_filter=True,
                                      vad_parameters={"min_silence_duration_ms": 300},
                                      condition_on_previous_text=False,
                                      hotwords=None if language == "bn" else ", ".join(["Sammy, S.A.M.M.I."] + ([hint] if hint else [])))
        segs = list(segments)
        text = " ".join(s.text.strip() for s in segs).strip()
    # v4.7 confidence: duration-weighted mean token log-probability → probability, damped when Whisper thinks the
    # audio holds no speech. Low values mean "probably misheard" (the app then asks the user to check the text).
    conf, avg_lp, no_speech = 0.0, None, None
    if segs:
        dur = [max(0.05, float(s.end) - float(s.start)) for s in segs]
        avg_lp = sum(float(s.avg_logprob) * d for s, d in zip(segs, dur)) / sum(dur)
        no_speech = max(float(s.no_speech_prob) for s in segs)
        conf = math.exp(avg_lp)
        if no_speech > 0.6:
            conf *= (1.0 - no_speech)
    return {"text": text, "language": language or info.language, "prob": round(float(prob or info.language_probability), 3),
            "confidence": round(min(1.0, max(0.0, conf)), 3), "avg_logprob": None if avg_lp is None else round(avg_lp, 3),
            "no_speech_prob": None if no_speech is None else round(no_speech, 3), "ms": int((time.time() - t0) * 1000)}


def decode(wav: bytes):
    from faster_whisper.audio import decode_audio
    return decode_audio(io.BytesIO(wav), sampling_rate=16000)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.startswith("/health"):
            return self._json(200, {"ok": True, "ready": STATE["ready"], "device": STATE["device"], "model": STATE["name"], "error": STATE["error"]})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/shutdown":
            self._json(200, {"ok": True})
            threading.Thread(target=lambda: (time.sleep(0.2), os._exit(0)), daemon=True).start()
            return
        if u.path != "/transcribe":
            return self._json(404, {"error": "not found"})
        if not STATE["ready"]:
            return self._json(503, {"error": STATE["error"] or "model loading"})
        n = int(self.headers.get("Content-Length", "0"))
        wav = self.rfile.read(n)
        lang = parse_qs(u.query).get("lang", ["auto"])[0]
        # v4.7: names Whisper should expect (the user's city and name), e.g. "Dhaka" instead of "DACA"
        hint = re.sub(r"[^\w ,.'-]", "", parse_qs(u.query).get("hint", [""])[0])[:120]
        try:
            self._json(200, transcribe(wav, lang, hint))
        except Exception as e:
            self._json(500, {"error": str(e)})


def watch_parent(ppid: int):
    """Exit automatically if the S.A.M.M.I. main process dies (no orphan workers)."""
    import ctypes
    k = ctypes.windll.kernel32
    h = k.OpenProcess(0x00100000, False, ppid)  # SYNCHRONIZE
    if h:
        k.WaitForSingleObject(h, 0xFFFFFFFF)
    os._exit(0)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=47824)
    ap.add_argument("--model", default="small")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--parent", type=int, default=0)
    ap.add_argument("--models-dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "models"))
    a = ap.parse_args()
    if a.parent and sys.platform == "win32":
        threading.Thread(target=watch_parent, args=(a.parent,), daemon=True).start()
    threading.Thread(target=load_model, args=(a.model, a.device, a.models_dir), daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    print(f"[stt] listening on 127.0.0.1:{a.port}", flush=True)
    srv.serve_forever()
