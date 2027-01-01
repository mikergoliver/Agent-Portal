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
import re
from contextlib import asynccontextmanager
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .acp_manager import ACPHostClient
from .config import (
    ACP_HOSTS,
    BOOKSTACK_BASE_URL,
    BOOKSTACK_ENABLED,
    BOOKSTACK_TOKEN_ID,
    BOOKSTACK_TOKEN_SECRET,
    DB_PATH,
    NOTIFY_WEBHOOK_URL,
    OLLAMA_BASE_URL,
    OLLAMA_ENABLED,
    OLLAMA_META,
    KIWIX_TOOL_URL,
    OPENWEBUI_API_KEY,
    OPENWEBUI_URL,
    PORTAL_META,
    SNIPPETS,
    STATIC_DIR,
    TTS_BASE_URL,
    TTS_ENABLED,
    TTS_MODEL,
    TTS_SPEED,
    TTS_VOICE,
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

        if NOTIFY_WEBHOOK_URL:
            self._maybe_dispatch_webhook(event)

    def _maybe_dispatch_webhook(self, event: dict[str, Any]) -> None:
        """Fire a non-blocking outbound notification (e.g. ntfy) on key events."""
        etype = event.get("type")
        title = ""
        body = ""
        priority = "default"
        if etype == "permission_request":
            perm = event.get("permission") or {}
            tc = perm.get("toolCall") or {}
            host = event.get("host") or "host"
            title = f"Approval needed on {host}"
            body = tc.get("title") or tc.get("name") or "Tool approval requested"
            priority = "high"
        elif etype == "turn_end":
            host = event.get("host") or "host"
            stitle = event.get("title") or "Session"
            if event.get("error"):
                title = f"AGY error on {host}"
                body = f"{stitle}: {event['error']}"
            else:
                title = f"AGY finished on {host}"
                body = stitle
        elif etype == "ollama_done":
            stitle = event.get("title") or "Ollama Chat"
            title = "Ollama error" if event.get("error") else "Ollama reply ready"
            body = f"{stitle}: {event['error']}" if event.get("error") else stitle
        else:
            return

        async def _send() -> None:
            try:
                async with httpx.AsyncClient(timeout=6.0) as client:
                    await client.post(
                        NOTIFY_WEBHOOK_URL,
                        content=body.encode("utf-8"),
                        headers={
                            "Title": title,
                            "Priority": priority,
                        },
                    )
            except Exception as exc:
                log.debug("Notification webhook failed: %s", exc)

        asyncio.create_task(_send())


# Singleton hub and backend service managers shared across HTTP & WS routes
hub = ConnectionHub()
acp_clients: dict[str, ACPHostClient] = {
    hid: ACPHostClient(cfg, hub.broadcast) for hid, cfg in ACP_HOSTS.items()
}
ollama_store = OllamaStore(
    DB_PATH,
    OLLAMA_BASE_URL,
    hub.broadcast,
    openwebui_url=OPENWEBUI_URL,
    openwebui_api_key=OPENWEBUI_API_KEY,
    kiwix_url=KIWIX_TOOL_URL,
)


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


class ImageAttachment(BaseModel):
    """Base64-encoded image attachment sent alongside a prompt."""

    name: str = "image.png"
    mimeType: str = "image/png"
    data: str


class PromptReq(BaseModel):
    """User prompt text (and optional images) submitted to an ACP session."""

    text: str = ""
    images: list[ImageAttachment] = Field(default_factory=list)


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
    """User message submitted to an Ollama thread (optionally switching model, KB, or images)."""

    text: str = ""
    model: str | None = None
    knowledge: str | None = None
    images: list[ImageAttachment] = Field(default_factory=list)


class OllamaRegenerateReq(BaseModel):
    """Regenerate the last assistant reply with optional model or knowledge override."""

    model: str | None = None
    knowledge: str | None = None


class OllamaUnloadReq(BaseModel):
    """Optional model name to evict from VRAM (omitting evicts all loaded models)."""

    model: str | None = None


class BookStackPageReq(BaseModel):
    """Payload to create a Markdown page inside a BookStack book."""

    bookId: int
    name: str
    markdown: str
    tags: list[dict[str, str]] = Field(default_factory=list)


class TtsSpeakReq(BaseModel):
    """Payload to synthesize natural speech from assistant reply text."""

    text: str
    voice: str | None = None
    speed: float | None = None


# ---------- Health & Target Discovery ----------

@app.get("/api/health")
async def health():
    """Return portal metadata, ordered ACP host statuses, Ollama availability, snippets, and BookStack status."""
    if OLLAMA_ENABLED:
        ollama_info, ollama_kb, ollama_running, ollama_kiwix = await asyncio.gather(
            ollama_store.list_models(),
            ollama_store.list_knowledge(),
            ollama_store.list_running(),
            ollama_store.list_kiwix_archives(),
        )
    else:
        ollama_info = {"online": False, "models": [], "error": "Disabled in config"}
        ollama_kb = []
        ollama_running = []
        ollama_kiwix = []

    return {
        "ok": True,
        "portal": PORTAL_META,
        "hostOrder": list(acp_clients.keys()),
        "hosts": {hid: c.get_status() for hid, c in acp_clients.items()},
        "snippets": SNIPPETS,
        "bookstack": {
            "enabled": BOOKSTACK_ENABLED,
            "baseUrl": BOOKSTACK_BASE_URL if BOOKSTACK_ENABLED else "",
        },
        "tts": {
            "enabled": TTS_ENABLED,
            "voice": TTS_VOICE,
            "speed": TTS_SPEED,
        },
        "ollama": {
            **OLLAMA_META,
            "online": ollama_info["online"],
            "models": ollama_info["models"],
            "runningModels": ollama_running,
            "knowledge": ollama_kb,
            "kiwix": {
                "enabled": bool(KIWIX_TOOL_URL),
                "archiveCount": len(ollama_kiwix),
                "archives": ollama_kiwix,
            },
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
    if not req.text.strip() and not req.images:
        raise HTTPException(status_code=400, detail="Empty prompt")
    try:
        img_dicts = [img.model_dump() for img in req.images]
        await client.start_prompt(session_id, req.text, images=img_dicts)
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


@app.get("/api/ollama/knowledge")
async def ollama_knowledge():
    """Fetch available Open WebUI Knowledge Base collections."""
    _ensure_ollama_enabled()
    return {"knowledge": await ollama_store.list_knowledge()}


@app.get("/api/ollama/ps")
async def ollama_ps():
    """Return models currently loaded in Ollama VRAM/RAM."""
    _ensure_ollama_enabled()
    return {"runningModels": await ollama_store.list_running()}


@app.post("/api/ollama/unload")
async def ollama_unload(req: OllamaUnloadReq | None = None):
    """Evict one or all loaded Ollama models from VRAM immediately."""
    _ensure_ollama_enabled()
    target_model = req.model if req else None
    remaining = await ollama_store.unload_models(model=target_model)
    return {"ok": True, "runningModels": remaining}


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
    if not req.text.strip() and not req.images:
        raise HTTPException(status_code=400, detail="Empty prompt")
    try:
        img_dicts = [img.model_dump() for img in req.images]
        await ollama_store.start_chat(
            thread_id,
            req.text,
            model=req.model,
            knowledge=req.knowledge,
            images=img_dicts,
        )
        return {"ok": True}
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/ollama/threads/{thread_id}/regenerate")
async def ollama_regenerate(thread_id: str, req: OllamaRegenerateReq):
    """Remove the last assistant reply and regenerate with the selected model/KB."""
    _ensure_ollama_enabled()
    try:
        await ollama_store.regenerate_last(
            thread_id,
            model=req.model,
            knowledge=req.knowledge,
        )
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


# ---------- BookStack Wiki Integration ----------

def _ensure_bookstack_enabled() -> None:
    if not BOOKSTACK_ENABLED:
        raise HTTPException(status_code=404, detail="BookStack integration is not configured in config.json")


def _bookstack_headers() -> dict[str, str]:
    return {
        "Authorization": f"Token {BOOKSTACK_TOKEN_ID}:{BOOKSTACK_TOKEN_SECRET}",
        "Accept": "application/json",
    }


@app.get("/api/bookstack/books")
async def bookstack_list_books():
    """Fetch available BookStack books so the user can pick a destination wiki book."""
    _ensure_bookstack_enabled()
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            r = await client.get(
                f"{BOOKSTACK_BASE_URL}/api/books?count=100",
                headers=_bookstack_headers(),
            )
            r.raise_for_status()
            data = r.json()
            books = [
                {"id": b["id"], "name": b.get("name", f"Book {b['id']}"), "slug": b.get("slug", "")}
                for b in (data.get("data") or [])
                if isinstance(b, dict) and b.get("id")
            ]
            books.sort(key=lambda x: x["name"].lower())
            return {"books": books}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"BookStack error: {exc}") from exc


@app.post("/api/bookstack/pages")
async def bookstack_create_page(req: BookStackPageReq):
    """Create a Markdown wiki page inside the chosen BookStack book."""
    _ensure_bookstack_enabled()
    name = req.name.strip()
    if not name or not req.markdown.strip():
        raise HTTPException(status_code=400, detail="Page title and content are required")
    payload: dict[str, Any] = {
        "book_id": req.bookId,
        "name": name,
        "markdown": req.markdown,
    }
    if req.tags:
        payload["tags"] = req.tags
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            r = await client.post(
                f"{BOOKSTACK_BASE_URL}/api/pages",
                headers={**_bookstack_headers(), "Content-Type": "application/json"},
                json=payload,
            )
            if r.status_code >= 400:
                detail = r.text[:300]
                try:
                    err_json = r.json()
                    detail = (err_json.get("error") or {}).get("message") or detail
                except Exception:
                    pass
                raise HTTPException(status_code=r.status_code, detail=f"BookStack: {detail}")
            page = r.json()
            page_id = page.get("id")
            book_slug = ""
            try:
                br = await client.get(
                    f"{BOOKSTACK_BASE_URL}/api/books/{req.bookId}",
                    headers=_bookstack_headers(),
                )
                if br.status_code == 200:
                    book_slug = br.json().get("slug", "")
            except Exception:
                pass
            page_slug = page.get("slug", "")
            page_url = (
                f"{BOOKSTACK_BASE_URL}/books/{book_slug}/page/{page_slug}"
                if book_slug and page_slug
                else f"{BOOKSTACK_BASE_URL}/link/{page_id}"
            )
            return {"ok": True, "id": page_id, "name": page.get("name", name), "url": page_url}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"BookStack error: {exc}") from exc


# ---------- Neural Text-to-Speech (Kokoro / OpenAI-compatible) ----------

def _clean_text_for_tts(raw: str) -> str:
    """Strip Markdown syntax, URLs, and fenced code blocks so replies sound natural aloud."""
    text = raw or ""
    # Replace fenced code blocks with a brief spoken note
    text = re.sub(r"```[\s\S]*?```", " Code block omitted. ", text)
    # Replace markdown links [label](url) with just label
    text = re.sub(r"\[([^\]]+)\]\((?:https?|file)://[^)]+\)", r"\1", text)
    # Remove bare URLs
    text = re.sub(r"https?://\S+", "", text)
    # Remove inline code backticks while keeping the word
    text = re.sub(r"`([^`]+)`", r"\1", text)
    # Remove markdown headings, blockquotes, horizontal rules, table pipes, emphasis markers
    text = re.sub(r"^\s{0,3}#{1,6}\s+", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*>\s?", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*[-*_]{3,}\s*$", " ", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*[-*+]\s+", "", text, flags=re.MULTILINE)
    text = re.sub(r"[*_~|]+", " ", text)
    # Collapse whitespace
    text = re.sub(r"\s+", " ", text).strip()
    return text[:4000]


@app.get("/api/tts/voices")
async def tts_voices():
    """Return available neural TTS voices from the configured Kokoro/OpenAI TTS backend."""
    if not TTS_ENABLED:
        return {"enabled": False, "voices": []}
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            r = await client.get(f"{TTS_BASE_URL}/v1/audio/voices")
            r.raise_for_status()
            data = r.json()
            raw_voices = data.get("voices") if isinstance(data, dict) else data
            voices: list[str] = []
            if isinstance(raw_voices, list):
                for item in raw_voices:
                    if isinstance(item, dict):
                        vid = item.get("id") or item.get("name")
                        if vid:
                            voices.append(str(vid))
                    elif isinstance(item, str) and item:
                        voices.append(item)
            return {"enabled": True, "defaultVoice": TTS_VOICE, "voices": voices}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"TTS voice list failed: {exc}") from exc


@app.post("/api/tts/speak")
async def tts_speak(req: TtsSpeakReq):
    """Synthesize natural neural speech (MP3) for the given text."""
    if not TTS_ENABLED:
        raise HTTPException(status_code=404, detail="TTS backend is not configured in config.json")
    cleaned = _clean_text_for_tts(req.text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Nothing speakable in text")
    voice = (req.voice or TTS_VOICE).strip() or TTS_VOICE
    speed = req.speed if req.speed is not None else TTS_SPEED
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=10.0, read=90.0, write=15.0, pool=10.0)) as client:
            r = await client.post(
                f"{TTS_BASE_URL}/v1/audio/speech",
                json={
                    "model": TTS_MODEL,
                    "input": cleaned,
                    "voice": voice,
                    "response_format": "mp3",
                    "speed": speed,
                },
            )
            r.raise_for_status()
            return Response(
                content=r.content,
                media_type="audio/mpeg",
                headers={"Cache-Control": "no-store"},
            )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"TTS synthesis failed: {exc}") from exc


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
