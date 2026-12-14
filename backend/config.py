"""Configuration loader for the AGY & Ollama Web Portal.

Loads portal branding, bind settings, Ollama connection details, and one or
more Antigravity ACP host definitions from a JSON file (default: ``config.json``
at the project root, or the path specified in ``PORTAL_CONFIG_PATH``).

If no config file is present, the portal falls back to a safe local-only setup
using ``agy acp`` in the current user's home directory and a local Ollama
endpoint at ``http://127.0.0.1:11434``.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

log = logging.getLogger("agy-portal.config")

# Core filesystem layout
BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
STATIC_DIR = BASE_DIR / "static"

# Allow overriding the SQLite database path via environment variable
DB_PATH = Path(os.environ.get("PORTAL_DB_PATH", str(DATA_DIR / "portal.db")))

# Locate the JSON configuration file
CONFIG_PATH = Path(os.environ.get("PORTAL_CONFIG_PATH", str(BASE_DIR / "config.json")))


def _default_config() -> dict[str, Any]:
    """Return a generic local-only fallback configuration when config.json is absent."""
    home_dir = str(Path.home())
    return {
        "portal": {
            "title": "AGY & Ollama Portal",
            "subtitle": "Self-hosted AI Control Plane",
        },
        "server": {
            "bind_host": "127.0.0.1",
            "bind_port": 8225,
        },
        "ollama": {
            "enabled": True,
            "base_url": "http://127.0.0.1:11434",
            "label": "Ollama Local",
            "subtitle": "Local LLM Chat",
            "accent": "#34d399",
        },
        "acp_hosts": [
            {
                "id": "local",
                "label": "local",
                "subtitle": "agy · Local Host",
                "accent": "#38bdf8",
                "cmd": ["agy", "acp"],
                "default_cwd": home_dir,
                "quick_cwds": [home_dir],
            }
        ],
    }


def _load_raw_config() -> dict[str, Any]:
    """Read and parse config.json, falling back to defaults if missing."""
    defaults = _default_config()
    if not CONFIG_PATH.exists():
        log.warning(
            "Config file %s not found; using built-in local defaults. "
            "Copy config.example.json to config.json to customize hosts.",
            CONFIG_PATH,
        )
        return defaults

    with CONFIG_PATH.open("r", encoding="utf-8") as fh:
        user_cfg = json.load(fh)

    if not isinstance(user_cfg, dict):
        raise ValueError(f"Expected JSON object in {CONFIG_PATH}")

    # Shallow-merge top-level sections with defaults so optional keys can be omitted
    merged: dict[str, Any] = {
        "portal": {**defaults["portal"], **(user_cfg.get("portal") or {})},
        "server": {**defaults["server"], **(user_cfg.get("server") or {})},
        "ollama": {**defaults["ollama"], **(user_cfg.get("ollama") or {})},
        "acp_hosts": user_cfg.get("acp_hosts", defaults["acp_hosts"]),
    }
    return merged


def _normalize_hosts(raw_hosts: Any) -> dict[str, dict[str, Any]]:
    """Validate and index ACP host entries into an ordered mapping keyed by host ID.

    Accepts either a list of host objects (recommended in config.json) or a dict
    keyed by host ID for backwards compatibility.
    """
    entries: list[dict[str, Any]]
    if isinstance(raw_hosts, dict):
        entries = [{"id": hid, **cfg} for hid, cfg in raw_hosts.items()]
    elif isinstance(raw_hosts, list):
        entries = list(raw_hosts)
    else:
        raise ValueError("'acp_hosts' must be a list of host objects")

    hosts: dict[str, dict[str, Any]] = {}
    default_home = str(Path.home())

    for idx, entry in enumerate(entries):
        if not isinstance(entry, dict):
            raise ValueError(f"acp_hosts[{idx}] must be a JSON object")
        host_id = str(entry.get("id", "")).strip()
        if not host_id or host_id == "ollama":
            raise ValueError(f"Invalid ACP host id at index {idx!r}: {host_id!r}")

        cmd = entry.get("cmd")
        if not isinstance(cmd, list) or not cmd or not all(isinstance(part, str) for part in cmd):
            raise ValueError(f"Host {host_id!r} must define a non-empty string list 'cmd'")

        default_cwd = str(entry.get("default_cwd") or default_home)
        quick_cwds = entry.get("quick_cwds")
        if not isinstance(quick_cwds, list) or not quick_cwds:
            quick_cwds = [default_cwd]

        hosts[host_id] = {
            "id": host_id,
            "label": str(entry.get("label") or host_id),
            "subtitle": str(entry.get("subtitle") or "Antigravity ACP Host"),
            "accent": str(entry.get("accent") or "#38bdf8"),
            "cmd": cmd,
            "default_cwd": default_cwd,
            "quick_cwds": [str(p) for p in quick_cwds],
        }

    return hosts


_RAW_CONFIG = _load_raw_config()

# Portal display metadata (used in the UI header and /api/health)
PORTAL_META: dict[str, str] = {
    "title": str(_RAW_CONFIG["portal"].get("title") or "AGY & Ollama Portal"),
    "subtitle": str(_RAW_CONFIG["portal"].get("subtitle") or "Self-hosted AI Control Plane"),
}

# HTTP bind defaults (also respected when running uvicorn programmatically)
BIND_HOST: str = os.environ.get("PORTAL_BIND_HOST", str(_RAW_CONFIG["server"].get("bind_host", "127.0.0.1")))
BIND_PORT: int = int(os.environ.get("PORTAL_BIND_PORT", str(_RAW_CONFIG["server"].get("bind_port", 8225))))

# Ollama backend settings
OLLAMA_ENABLED: bool = bool(_RAW_CONFIG["ollama"].get("enabled", True))
OLLAMA_BASE_URL: str = os.environ.get(
    "OLLAMA_BASE_URL",
    str(_RAW_CONFIG["ollama"].get("base_url", "http://127.0.0.1:11434")),
)
OLLAMA_META: dict[str, Any] = {
    "enabled": OLLAMA_ENABLED,
    "id": "ollama",
    "label": str(_RAW_CONFIG["ollama"].get("label") or "Ollama Local"),
    "subtitle": str(_RAW_CONFIG["ollama"].get("subtitle") or "Local LLM Chat"),
    "accent": str(_RAW_CONFIG["ollama"].get("accent") or "#34d399"),
}

# Ordered mapping of host_id -> ACP host configuration
ACP_HOSTS: dict[str, dict[str, Any]] = _normalize_hosts(_RAW_CONFIG["acp_hosts"])
