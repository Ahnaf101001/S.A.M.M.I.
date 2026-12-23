# S.A.M.M.I.

**Sophisticated Adaptive Multimodal Machine Intelligence** — "Sammy" — a voice-first AI assistant for Windows (Electron + TypeScript) with a companion Android app.

- Talks and listens in English, বাংলা and Banglish (local Whisper STT; Kokoro / Microsoft neural / OpenAI / ElevenLabs voices)
- 49 tools: PC control and diagnostics, live web research with citations, Markdown memory vault, screen & camera vision, reminders, image & video creation (ComfyUI / A1111 / FFmpeg offline, or cloud APIs)
- Offline · Hybrid · Online modes; local models through Ollama or llama.cpp, or your own Gemini / OpenAI / Anthropic keys
- Her own local model, `sammi-qwen2.5:3b` (`ollama/Modelfile`): identity, tool rules and 4 GB-GPU tuning built in, with automatic fallback to `qwen2.5:3b`
- Knows her own manual: questions about installing, voice, settings or troubleshooting are answered from `../Guide` (offline RAG, `sammi_help`)
- Two-tier approval gate: destructive actions always wait for your yes/no
- Thermal modes (Cool / Balanced / Performance) that keep laptop GPUs cool

## Quick start (developer copy)

```powershell
powershell -ExecutionPolicy Bypass -File .\Install-SAMMI.ps1   # deps, build, voice engine, Ollama models + sammi-qwen2.5:3b
.\Start-SAMMI.bat                                              # start   (Stop-SAMMI.bat to stop)
```

| Command | What it does |
|---|---|
| `npm run build` | Compile main process, renderer and styles |
| `npm test` | Unit tests (468) |
| `npm run typecheck` | Type-check main process and renderer |
| `npm run test:lifecycle` | Start → health → stop → zero leftover processes |
| `npm run dist` | Windows installer + portable zip → `../Installer` |
| `npm run apk` | Signed Android APK → `../APK/S.A.M.M.I.apk` (needs Android Studio SDK + JBR) |
| `npm run screenshots` / `npm run docs` | Manual screenshots and PDF guides → `../Guide` |

API keys go in `.env` (see `.env.example`). Personal data — `.env`, `config/settings.json`, `vault/`, `logs/`, `outputs/` and the APK signing key in `mobile/signing/` — is git-ignored and stays on your PC.
