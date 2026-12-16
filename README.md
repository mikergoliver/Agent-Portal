# AGY & Ollama Web Portal

A lightweight, self-hosted web and Progressive Web App (PWA) control plane for running **Antigravity CLI (`agy acp`)** agent sessions across one or more local or SSH-reachable Linux hosts alongside **local Ollama** LLM chats.

Designed to work cleanly on phones, tablets, and desktop browsers with zero frontend build tools and zero external CDN dependencies.

---

## Features

- **Multi-Host Antigravity ACP Support:** Talk to local `agy acp` processes and remote hosts over SSH (`ssh <host> agy acp`) from one unified sidebar.
- **Interactive Tool Approval Dock:** Commands outside your Antigravity allowlist appear as pinned Allow / Deny cards in the UI, complete with per-host unread badges and an optional per-session **Auto-approve** toggle.
- **Session Controls & VRAM Management:** Switch working directories, models, thinking levels, and agent modes live; view context window usage, inspect loaded Ollama VRAM models (`/api/ps`), and evict VRAM with one click.
- **SQLite-Backed Ollama & Open WebUI RAG Chat:** Chat with local Ollama models directly or via Open WebUI with selectable Knowledge Base (RAG) collections, per-thread system prompts, thread renaming, **↻ Retry** regeneration with any model, streaming output, and tokens-per-second telemetry.
- **Image / Screenshot Attachments:** Attach, paste (`Ctrl+V`), or drag-and-drop images with automatic client-side resizing for both ACP agents and vision-capable Ollama/Open WebUI models.
- **Custom `/` Macros & Slash Commands:** Combine agent slash commands with configurable prompt macros (`snippets` in `config.json`) across both ACP and Ollama tabs.
- **Voice Dictation & Neural Text-to-Speech (TTS):** Built-in Web Speech dictation plus optional OpenAI-compatible neural TTS (e.g. Kokoro-FastAPI) with live sentence-by-sentence streaming playback, voice picker, Auto-speak toggle, and browser speech fallback.
- **Background Notifications & Wiki Export:** Browser/PWA notifications (plus optional ntfy/webhook push) when tool approvals arrive or turns complete, plus one-click Markdown export and direct **Save to BookStack** publishing.
- **Mobile & PWA Friendly:** Installable PWA (`manifest.webmanifest` + network-only `sw.js`), responsive drawer layout, wide-screen toggle, keyboard shortcuts (`Ctrl+Enter` send, `Ctrl+K` new chat, `Esc` stop), and automatic mid-turn reconnect/resync if a mobile browser sleeps.
- **Config-Driven UI:** Add, rename, or color-code hosts, macros, TTS, BookStack, and webhooks in `config.json` without touching HTML, CSS, or JavaScript.

---

## Architecture

```text
Browser / Mobile PWA (vanilla HTML/CSS/JS)
        │  REST (/api/*) + WebSocket (/ws)
        ▼
FastAPI Backend (backend/app.py)
   ├── ConnectionHub ──► fans out live tokens, tool updates, & permission prompts
   ├── ACPHostClient (per configured host in backend/acp_manager.py)
   │      ├── Local host:   stdin/stdout JSON-RPC 2.0 ──► agy acp
   │      └── Remote host:  stdin/stdout JSON-RPC 2.0 ──► ssh <host> agy acp
   └── OllamaStore (backend/ollama_store.py)
          ├── SQLite (data/portal.db) ──► threads & messages
          └── HTTP streaming (/api/tags, /api/chat) ──► Ollama server
```

---

## Prerequisites

- **Python 3.11+**
- **Antigravity CLI (`agy`)** installed and authenticated on each host you want to control
- **Passwordless SSH (`BatchMode=yes`)** configured in `~/.ssh/config` for any remote ACP hosts
- *(Optional)* An **Ollama** instance reachable over localhost, LAN, or Tailscale

---

## Quick Start

```bash
# 1. Clone the repository
git clone <your-repo-url> agy-portal
cd agy-portal

# 2. Create a Python virtual environment and install dependencies
python3 -m venv venv
./venv/bin/pip install -r requirements.txt

# 3. Create your personal config (config.json is gitignored)
cp config.example.json config.json
$EDITOR config.json

# 4. Run the portal locally
./venv/bin/uvicorn backend.app:app --host 127.0.0.1 --port 8225 --ws-ping-interval 30 --ws-ping-timeout 30
```

Open `http://127.0.0.1:8225` in your browser.

---

## Configuration

Copy [`config.example.json`](config.example.json) to `config.json` and customize it for your machines:

```json
{
  "portal": {
    "title": "AGY & Ollama Portal",
    "subtitle": "Self-hosted AI Control Plane"
  },
  "server": {
    "bind_host": "127.0.0.1",
    "bind_port": 8225
  },
  "ollama": {
    "enabled": true,
    "base_url": "http://127.0.0.1:11434",
    "label": "Ollama Local",
    "subtitle": "Local LLM Chat",
    "accent": "#34d399"
  },
  "acp_hosts": [
    {
      "id": "local",
      "label": "local",
      "subtitle": "agy · Local Host",
      "accent": "#38bdf8",
      "cmd": ["agy", "acp"],
      "default_cwd": "/home/youruser",
      "quick_cwds": ["/home/youruser", "/home/youruser/projects"]
    }
  ]
}
```

### Configuration Fields

| Key | Description |
| --- | --- |
| `portal.title` / `portal.subtitle` | Branding shown in the sidebar header and browser tab title. |
| `ollama.enabled` | Set to `false` to hide the Ollama tab and disable `/api/ollama/*` routes. |
| `ollama.base_url` | Base URL of your Ollama server (e.g., `http://127.0.0.1:11434`). |
| `ollama.openwebui_url` / `openwebui_api_key` | *(Optional)* Open WebUI URL and API key for Knowledge Base (RAG) routing. |
| `acp_hosts[].id` | Unique URL-safe host identifier (cannot be `"ollama"`). |
| `acp_hosts[].cmd` | Command array spawned as a persistent subprocess (local `agy acp` or `ssh ... agy acp`). |
| `acp_hosts[].accent` | Hex accent color applied dynamically to the UI when this host is selected. |
| `acp_hosts[].default_cwd` / `quick_cwds` | Default working directory and dropdown presets for new sessions. |
| `snippets` | *(Optional)* Custom `/` slash-menu prompt macros (`name`, `description`, `prompt`, `targets`). |
| `bookstack` | *(Optional)* BookStack `base_url`, `token_id`, and `token_secret` for one-click wiki publishing. |
| `notifications.webhook_url` | *(Optional)* Outbound webhook (e.g., ntfy topic URL) for approvals and turn completions. |
| `tts` | *(Optional)* OpenAI-compatible neural TTS server (e.g., Kokoro-FastAPI) `base_url`, `voice`, `model`, `speed`. |

### Environment Variable Overrides

- `PORTAL_CONFIG_PATH` — Custom path to `config.json`
- `PORTAL_DB_PATH` — Custom path to the SQLite database (default: `data/portal.db`)
- `OLLAMA_BASE_URL` / `OPENWEBUI_URL` / `OPENWEBUI_API_KEY` — Override Ollama & Open WebUI settings
- `BOOKSTACK_URL` / `BOOKSTACK_TOKEN_ID` / `BOOKSTACK_TOKEN_SECRET` — Override BookStack credentials
- `TTS_BASE_URL` / `TTS_VOICE` — Override neural TTS backend & default voice
- `PORTAL_WEBHOOK_URL` — Override outbound notification webhook URL
- `PORTAL_BIND_HOST` / `PORTAL_BIND_PORT` — Override server bind defaults

---

## Using Other Agents (Claude Code, Codex, Gemini CLI, OpenCode)

Because the backend speaks the standard **Agent Client Protocol (ACP)** over stdin/stdout JSON-RPC 2.0, you are **not locked into `agy`** — any agent with native ACP support or an ACP adapter can be plugged into `config.json` with zero code changes:

| Agent | Setup | `"cmd"` in `config.json` |
| --- | --- | --- |
| **Antigravity (`agy`)** | Native ACP support | `["agy", "acp"]` |
| **Claude Code** | `npm install -g @agentclientprotocol/claude-agent-acp` | `["claude-agent-acp"]` |
| **Codex CLI** | `npm install -g @agentclientprotocol/codex-acp` | `["codex-acp"]` |
| **Gemini CLI** | Native ACP support | `["gemini", "--acp"]` |
| **OpenCode** | Native ACP support | `["opencode", "acp"]` |

For example, to add a local Claude Code tab in `config.json`:

```json
{
  "id": "claude-local",
  "label": "Claude Code",
  "subtitle": "claude · Local Host",
  "accent": "#f59e0b",
  "cmd": ["claude-agent-acp"],
  "default_cwd": "/home/youruser/projects",
  "quick_cwds": ["/home/youruser/projects"]
}
```

### Notes for Non-AGY Agents

- **Remote SSH hosts:** Prepend `["ssh", "-o", "BatchMode=yes", "hostname", ...]` and specify the full path to the binary (e.g., `/home/youruser/.npm-global/bin/claude-agent-acp`) if your non-interactive SSH shell does not load `nvm`/npm into `PATH`.
- **Saved session listing:** Not all ACP adapters implement the optional `session/list` method yet. Starting new chats, streaming output, tool calls, and interactive permission prompts still work normally; older sessions simply won't populate in the sidebar.
- **Model/mode selectors:** The topbar dropdowns populate automatically when an agent advertises ACP `configOptions` and auto-hide cleanly if an adapter does not expose them.

---

## Deploying as a `systemd` User Service

An example unit is provided in [`deploy/agy-portal.service.example`](deploy/agy-portal.service.example):

```bash
mkdir -p ~/.config/systemd/user
cp deploy/agy-portal.service.example ~/.config/systemd/user/agy-portal.service
# Edit paths inside ~/.config/systemd/user/agy-portal.service
systemctl --user daemon-reload
systemctl --user enable --now agy-portal.service
```

To allow user services to start on boot without an active login session:

```bash
sudo loginctl enable-linger "$USER"
```

### Remote Access via Tailscale (Recommended)

Because this portal gives live shell/agent access to your configured hosts, **never expose port `8225` directly to the public internet without strong authentication.**

Keeping it bound to `127.0.0.1:8225` and publishing it privately over your tailnet with HTTPS (which also enables mobile PWA install) is as simple as:

```bash
tailscale serve --bg http://127.0.0.1:8225
```

---

## Project Layout

```text
agy-portal/
├── backend/
│   ├── __init__.py       # Package marker
│   ├── app.py            # FastAPI routes, WebSocket ConnectionHub, static/PWA serving
│   ├── acp_manager.py    # Persistent `agy acp` JSON-RPC 2.0 subprocess & permission manager
│   ├── config.py         # JSON config & environment override loader
│   └── ollama_store.py   # SQLite thread persistence & streaming Ollama client
├── static/
│   ├── index.html        # Single-page app shell
│   ├── app.js            # Dynamic UI, safe Markdown renderer, WS client & reconnect resync
│   ├── styles.css        # Responsive dark theme (mobile, tablet, desktop/wide mode)
│   ├── manifest.webmanifest
│   ├── sw.js             # Network-only PWA service worker
│   └── icon.svg
├── deploy/
│   └── agy-portal.service.example
├── config.example.json   # Safe template to copy to config.json
├── requirements.txt
├── LICENSE
└── README.md
```

---

## License

Released under the [MIT License](LICENSE).
