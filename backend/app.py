"""FastAPI application for the AGY & Ollama Web Portal.

Exposes:
- REST endpoints for managing Antigravity ACP sessions across one or more
  configured hosts (local or over SSH).
- REST endpoints for SQLite-backed Ollama chat threads and model discovery.
- A single WebSocket endpoint (``/ws``) that broadcasts real-time streaming
  tokens, tool-call updates, permission prompts, and host health changes to all
  connected browser tabs / PWA clients.
- Static assets and PWA manifest/service worker for mobile & desktop install.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .acp_manager import ACPHostClient
from .config import (
    ACP_HOSTS,
    DB_PATH,
    OLLAMA_BASE_URL,
    OLLAMA_ENABLED,
    OLLAMA_META,
    PORTAL_META,
    STATIC_DIR,
)
from .ollama_store import OllamaStore

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
log = logging.getLogger("agy-portal")


class ConnectionHub:
    """Tracks active WebSocket clients and fans out JSON events to all of them."""

    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()
        self._lock = asyncio.Lock()

    async def add(self, ws: WebSocket) -> None:
        """Register an accepted WebSocket connection."""
        async with self._lock:
            self._clients.add(ws)

    async def remove(self, ws: WebSocket) -> None:
        """Remove a closed or disconnected WebSocket connection."""
        async with self._lock:
            self._clients.discard(ws)

    async def broadcast(self, event: dict[str, Any]) -> None:
        """Send an event payload to every connected client, pruning dead sockets."""
        async with self._lock:
            targets = list(self._clients)

        dead: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_json(event)
            except Exception:
                dead.append(ws)

        if dead:
            async with self._lock:
                for ws in dead:
                    self._clients.discard(ws)


# Singleton hub and backend service managers shared across HTTP & WS routes
hub = ConnectionHub()
acp_clients: dict[str, ACPHostClient] = {
    hid: ACPHostClient(cfg, hub.broadcast) for hid, cfg in ACP_HOSTS.items()
}
ollama_store = OllamaStore(DB_PATH, OLLAMA_BASE_URL, hub.broadcast)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Warm up ACP host subprocesses on startup and tear them down cleanly on exit."""
    async def warm(client: ACPHostClient) -> None:
        try:
            await client.ensure_connected()
        except Exception as exc:
            # Non-fatal: the host can still be connected lazily or via /reconnect
            log.warning("[%s] Initial warm-up failed (will retry on demand): %s", client.host_id, exc)

    warm_tasks = [asyncio.create_task(warm(c)) for c in acp_clients.values()]
    yield
    for task in warm_tasks:
        if not task.done():
            task.cancel()
    await asyncio.gather(*(c.shutdown() for c in acp_clients.values()), return_exceptions=True)


app = FastAPI(title=PORTAL_META["title"], lifespan=lifespan)


def _get_host(host: str) -> ACPHostClient:
    """Look up a configured ACP host client or raise HTTP 404."""
    client = acp_clients.get(host)
    if not client:
        raise HTTPException(status_code=404, detail=f"Unknown host: {host}")
    return client


def _ensure_ollama_enabled() -> None:
    """Guard Ollama routes when Ollama support is disabled in config.json."""
    if not OLLAMA_ENABLED:
        raise HTTPException(status_code=404, detail="Ollama integration is disabled in config.json")


# ---------- Request Schemas ----------

class NewSessionReq(BaseModel):
    """Payload to start a new ACP session in an optional working directory."""

    cwd: str | None = None


class LoadSessionReq(BaseModel):
    """Payload to load/resume an existing ACP session."""

    cwd: str | None = None


class ConfigReq(BaseModel):
    """Payload to update an ACP session config option (model, mode, thought_level, auto_approve)."""

    configId: str
    value: Any


class PromptReq(BaseModel):
    """User prompt text submitted to an ACP session."""

    text: str


class PermissionRespReq(BaseModel):
    """Selected option ID (or 'cancelled') for a pending ACP permission prompt."""

    optionId: str


class CreateOllamaThreadReq(BaseModel):
    """Payload to create a new SQLite-backed Ollama conversation thread."""

    model: str
    title: str | None = None
    systemPrompt: str | None = ""


class UpdateOllamaThreadReq(BaseModel):
    """Partial update for an Ollama thread's model, title, or system prompt."""

    model: str | None = None
    title: str | None = None
    systemPrompt: str | None = None


class OllamaChatReq(BaseModel):
    """User message submitted to an Ollama thread (optionally switching model)."""

    text: str
    model: str | None = None


# ---------- Health & Target Discovery ----------

@app.get("/api/health")
async def health():
    """Return portal metadata, ordered ACP host statuses, and Ollama availability."""
    if OLLAMA_ENABLED:
        ollama_info = await ollama_store.list_models()
    else:
        ollama_info = {"online": False, "models": [], "error": "Disabled in config"}

    return {
        "ok": True,
        "portal": PORTAL_META,
        "hostOrder": list(acp_clients.keys()),
        "hosts": {hid: c.get_status() for hid, c in acp_clients.items()},
        "ollama": {
            **OLLAMA_META,
            "online": ollama_info["online"],
            "models": ollama_info["models"],
            "error": ollama_info["error"],
        },
    }


# ---------- Antigravity ACP Routes ----------

@app.post("/api/acp/{host}/reconnect")
async def acp_reconnect(host: str):
    """Restart the persistent `agy acp` subprocess for the specified host."""
    client = _get_host(host)
    try:
        return await client.reconnect()
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/acp/{host}/sessions")
async def acp_list_sessions(host: str, cwd: str | None = None):
    """List saved ACP sessions on the target host, optionally filtered by working directory."""
    client = _get_host(host)
    try:
        sessions = await client.list_sessions(cwd=cwd)
        return {"host": host, "sessions": sessions}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/acp/{host}/sessions")
async def acp_new_session(host: str, req: NewSessionReq):
    """Create a fresh ACP session on the target host and return its initial snapshot."""
    client = _get_host(host)
    try:
        return await client.new_session(cwd=req.cwd)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/acp/{host}/sessions/{session_id}/load")
async def acp_load_session(host: str, session_id: str, req: LoadSessionReq):
    """Load an existing ACP session (or return its in-memory live snapshot if mid-turn)."""
    client = _get_host(host)
    try:
        return await client.load_session(session_id, cwd=req.cwd)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/acp/{host}/sessions/{session_id}/config")
async def acp_set_config(host: str, session_id: str, req: ConfigReq):
    """Change an ACP session option (e.g., model, thought_level, mode, or auto_approve)."""
    client = _get_host(host)
    try:
        return await client.set_config(session_id, req.configId, req.value)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/acp/{host}/sessions/{session_id}/prompt")
async def acp_prompt(host: str, session_id: str, req: PromptReq):
    """Start an asynchronous agent turn; streamed updates are pushed over WebSocket."""
    client = _get_host(host)
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="Empty prompt")
    try:
        await client.start_prompt(session_id, req.text)
        return {"ok": True}
    except Exception as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/acp/{host}/sessions/{session_id}/cancel")
async def acp_cancel(host: str, session_id: str):
    """Cancel an in-flight agent turn and dismiss any waiting permission prompts for it."""
    client = _get_host(host)
    await client.cancel_turn(session_id)
    return {"ok": True}


@app.post("/api/acp/{host}/permissions/{perm_id}")
async def acp_permission(host: str, perm_id: str, req: PermissionRespReq):
    """Reply to a pending server->client `session/request_permission` RPC call."""
    client = _get_host(host)
    try:
        return await client.respond_permission(perm_id, req.optionId)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


# ---------- Ollama Routes ----------

@app.get("/api/ollama/models")
async def ollama_models():
    """Fetch available models from the configured Ollama server."""
    _ensure_ollama_enabled()
    return await ollama_store.list_models()


@app.get("/api/ollama/threads")
async def ollama_list_threads():
    """Return all saved Ollama conversation threads ordered by most recently updated."""
    _ensure_ollama_enabled()
    return {"threads": ollama_store.list_threads()}


@app.post("/api/ollama/threads")
async def ollama_create_thread(req: CreateOllamaThreadReq):
    """Create a new persisted Ollama conversation thread."""
    _ensure_ollama_enabled()
    return ollama_store.create_thread(
        model=req.model,
        title=req.title or "New Ollama Chat",
        system_prompt=req.systemPrompt or "",
    )


@app.get("/api/ollama/threads/{thread_id}")
async def ollama_get_thread(thread_id: str):
    """Fetch a single Ollama thread with its full message history (plus live streaming text)."""
    _ensure_ollama_enabled()
    try:
        return ollama_store.get_thread(thread_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.patch("/api/ollama/threads/{thread_id}")
async def ollama_update_thread(thread_id: str, req: UpdateOllamaThreadReq):
    """Update an Ollama thread's model, title, or system prompt."""
    _ensure_ollama_enabled()
    try:
        return ollama_store.update_thread(
            thread_id,
            model=req.model,
            title=req.title,
            system_prompt=req.systemPrompt,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.delete("/api/ollama/threads/{thread_id}")
async def ollama_delete_thread(thread_id: str):
    """Cancel any active generation and delete an Ollama thread and its messages."""
    _ensure_ollama_enabled()
    ollama_store.delete_thread(thread_id)
    return {"ok": True}


@app.post("/api/ollama/threads/{thread_id}/chat")
async def ollama_chat(thread_id: str, req: OllamaChatReq):
    """Append a user prompt and begin streaming the Ollama reply over WebSocket."""
    _ensure_ollama_enabled()
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="Empty prompt")
    try:
        await ollama_store.start_chat(thread_id, req.text, model=req.model)
        return {"ok": True}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/ollama/threads/{thread_id}/cancel")
async def ollama_cancel(thread_id: str):
    """Signal an active Ollama streaming task to stop cleanly."""
    _ensure_ollama_enabled()
    ollama_store.cancel_chat(thread_id)
    return {"ok": True}


# ---------- WebSocket Stream ----------

@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    """Accept a browser WebSocket, send initial host state, and handle keepalive pings."""
    await ws.accept()
    await hub.add(ws)
    try:
        await ws.send_json({
            "type": "hello",
            "hostOrder": list(acp_clients.keys()),
            "hosts": {hid: c.get_status() for hid, c in acp_clients.items()},
        })
        while True:
            data = await ws.receive_text()
            if data == "ping":
                await ws.send_text("pong")
    except WebSocketDisconnect:
        pass
    finally:
        await hub.remove(ws)


# ---------- Static Assets & PWA Shell ----------

@app.get("/manifest.webmanifest")
async def manifest():
    """Serve the Web App Manifest so the portal can be installed as a PWA."""
    return FileResponse(
        STATIC_DIR / "manifest.webmanifest",
        media_type="application/manifest+json",
    )


@app.get("/sw.js")
async def service_worker():
    """Serve the minimal network-only service worker required for PWA installability."""
    return FileResponse(STATIC_DIR / "sw.js", media_type="application/javascript")


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
async def index():
    """Serve the single-page frontend application."""
    return FileResponse(STATIC_DIR / "index.html")
