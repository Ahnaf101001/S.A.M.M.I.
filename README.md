# S.A.M.M.I.

**Sophisticated Adaptive Multimodal Machine Intelligence** — "Sammy" — a voice-first AI assistant for Windows (Electron + TypeScript) with a companion Android app.

- Talks and listens in English, বাংলা and Banglish (local Whisper STT; Kokoro / Microsoft neural / OpenAI / ElevenLabs voices)
- 42 tools: PC control and diagnostics, live web research with citations, Markdown memory vault, screen & camera vision, reminders, image & video creation (ComfyUI / A1111 / FFmpeg offline, or cloud APIs)
- Offline · Hybrid · Online modes; local models through Ollama, or your own Gemini / OpenAI keys
- Two-tier approval gate: destructive actions always wait for your yes/no
- Thermal modes (Cool / Balanced / Performance) that keep laptop GPUs cool

## Quick start (developer copy)

```powershell
powershell -ExecutionPolicy Bypass -File .\Install-SAMMI.ps1   # deps, build, voice engine, Ollama models
.\Start-SAMMI.bat                                              # start   (Stop-SAMMI.bat to stop)
```

| Command | What it does |
|---|---|
| `npm run build` | Compile main process, renderer and styles |
| `npm test` | Unit tests |
| `npm run test:lifecycle` | Start → health → stop → zero leftover processes |
| `npm run dist` | Windows installer + portable zip → `../Installer` |
| `npm run apk` | Signed Android APK → `../APK/S.A.M.M.I.apk` (needs Android Studio SDK + JBR) |
| `npm run screenshots` / `npm run docs` | Manual screenshots and PDF guides → `../Guide` |

API keys go in `.env` (see `.env.example`). Personal data — `.env`, `config/settings.json`, `vault/`, `logs/`, `outputs/` and the APK signing key in `mobile/signing/` — is git-ignored and stays on your PC.
