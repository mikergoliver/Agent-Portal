# AGY & Ollama Web Portal

A lightweight, self-hosted web and Progressive Web App (PWA) control plane for running **Antigravity CLI (`agy acp`)** agent sessions across one or more local or SSH-reachable Linux hosts alongside **local Ollama** LLM chats.

Designed to work cleanly on phones, tablets, and desktop browsers with zero frontend build tools and zero external CDN dependencies.

---

## Features

- **Multi-Host Antigravity ACP Support:** Talk to local `agy acp` processes and remote hosts over SSH (`ssh <host> agy acp`) from one unified sidebar.
- **Interactive Tool Approval Dock:** Commands outside your Antigravity allowlist appear as pinned Allow / Deny cards in the UI, complete with per-host unread badges and an optional per-session **Auto-approve** toggle.
- **Session Controls:** Switch working directories, models, thinking levels, and agent modes live; view context window usage and slash-command autocomplete.
- **SQLite-Backed Ollama Chat:** Chat with any model served by your local or LAN/Tailscale Ollama instance, complete with per-thread system prompts, streaming thinking/response output, and tokens-per-second telemetry.
- **Mobile & PWA Friendly:** Installable PWA (`manifest.webmanifest` + network-only `sw.js`), responsive drawer layout, wide-screen toggle, keyboard shortcuts (`Ctrl+K`, `Esc`), and automatic mid-turn reconnect/resync if a mobile browser sleeps.
- **Config-Driven UI:** Add, rename, or color-code hosts in `config.json` without touching HTML, CSS, or JavaScript.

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
| `acp_hosts[].id` | Unique URL-safe host identifier (cannot be `"ollama"`). |
| `acp_hosts[].cmd` | Command array spawned as a persistent subprocess (local `agy acp` or `ssh ... agy acp`). |
| `acp_hosts[].accent` | Hex accent color applied dynamically to the UI when this host is selected. |
| `acp_hosts[].default_cwd` / `quick_cwds` | Default working directory and dropdown presets for new sessions. |

### Environment Variable Overrides

- `PORTAL_CONFIG_PATH` — Custom path to `config.json`
- `PORTAL_DB_PATH` — Custom path to the SQLite database (default: `data/portal.db`)
- `OLLAMA_BASE_URL` — Override `ollama.base_url`
- `PORTAL_BIND_HOST` / `PORTAL_BIND_PORT` — Override server bind defaults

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
