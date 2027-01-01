"""SQLite-backed Ollama thread store and streaming chat client.

Persists local LLM conversations in SQLite (``data/portal.db`` by default) and
streams responses from an Ollama HTTP API endpoint (``/api/tags`` and
``/api/chat``), broadcasting live deltas over the portal's WebSocket hub.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx

BroadcastFn = Callable[[dict[str, Any]], Awaitable[None]]


def _utc_now() -> str:
    """Return the current UTC timestamp formatted as ISO-8601."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class OllamaStore:
    """Manages persisted Ollama threads, model discovery, and streaming generation."""

    def __init__(
        self,
        db_path: Path,
        base_url: str,
        broadcast: BroadcastFn,
        openwebui_url: str = "",
        openwebui_api_key: str = "",
        kiwix_url: str = "",
    ):
        self.db_path = db_path
        self.base_url = base_url.rstrip("/")
        self.broadcast = broadcast
        self.openwebui_url = (openwebui_url or "").rstrip("/")
        self.openwebui_api_key = openwebui_api_key or ""
        self.kiwix_url = (kiwix_url or "").rstrip("/")

        # Track in-flight streaming tasks, cancellation flags, and live reconnect buffers
        self.active_tasks: dict[str, asyncio.Task] = {}
        self.cancel_events: dict[str, asyncio.Event] = {}
        self.live_buffers: dict[str, dict[str, str]] = {}
        self._init_db()

    def _conn(self) -> sqlite3.Connection:
        """Open a SQLite connection with dictionary-like row access."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        """Create the SQLite schema for Ollama threads and messages if missing."""
        with self._conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS ollama_threads (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    model TEXT NOT NULL,
                    system_prompt TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS ollama_messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    thread_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    thinking TEXT NOT NULL DEFAULT '',
                    meta TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (thread_id) REFERENCES ollama_threads(id) ON DELETE CASCADE
                );
                CREATE INDEX IF NOT EXISTS idx_ollama_msg_thread
                    ON ollama_messages(thread_id, id);
                """
            )

    async def list_models(self) -> dict[str, Any]:
        """Query Ollama's ``/api/tags`` endpoint and return normalized model metadata."""
        try:
            async with httpx.AsyncClient(timeout=6.0) as client:
                r = await client.get(f"{self.base_url}/api/tags")
                r.raise_for_status()
                data = r.json()
                models = []
                for m in data.get("models", []):
                    details = m.get("details") or {}
                    size_gb = round((m.get("size") or 0) / (1024 ** 3), 2)
                    models.append({
                        "name": m.get("name"),
                        "sizeGb": size_gb,
                        "parameterSize": details.get("parameter_size", ""),
                        "quantization": details.get("quantization_level", ""),
                        "family": details.get("family", ""),
                    })
                return {"online": True, "models": models, "error": None}
        except Exception as exc:
            return {"online": False, "models": [], "error": str(exc)}

    async def list_running(self) -> list[dict[str, Any]]:
        """Query Ollama's ``/api/ps`` endpoint to see models currently loaded in VRAM/RAM."""
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get(f"{self.base_url}/api/ps")
                r.raise_for_status()
                data = r.json()
                running = []
                for m in data.get("models") or []:
                    size_vram = m.get("size_vram") or 0
                    size_total = m.get("size") or 0
                    running.append({
                        "name": m.get("name") or m.get("model") or "",
                        "vramGb": round(size_vram / (1024 ** 3), 2),
                        "sizeGb": round(size_total / (1024 ** 3), 2),
                        "expiresAt": m.get("expires_at") or "",
                    })
                return running
        except Exception:
            return []

    async def unload_models(self, model: str | None = None) -> list[dict[str, Any]]:
        """Evict one or all currently loaded Ollama models from VRAM immediately."""
        targets: list[str]
        if model:
            targets = [model]
        else:
            targets = [m["name"] for m in await self.list_running() if m.get("name")]

        async with httpx.AsyncClient(timeout=15.0) as client:
            for name in targets:
                try:
                    await client.post(
                        f"{self.base_url}/api/generate",
                        json={"model": name, "keep_alive": 0},
                    )
                except Exception:
                    pass

        remaining = await self.list_running()
        await self.broadcast({
            "type": "ollama_ps",
            "runningModels": remaining,
        })
        return remaining

    def list_threads(self) -> list[dict[str, Any]]:
        """Return up to 100 most recently updated Ollama threads."""
        with self._conn() as conn:
            rows = conn.execute(
                """
                SELECT t.id, t.title, t.model, t.system_prompt, t.created_at, t.updated_at,
                       (SELECT COUNT(*) FROM ollama_messages m WHERE m.thread_id = t.id) AS msg_count
                FROM ollama_threads t
                ORDER BY t.updated_at DESC
                LIMIT 100
                """
            ).fetchall()
            return [
                {
                    "id": r["id"],
                    "title": r["title"],
                    "model": r["model"],
                    "systemPrompt": r["system_prompt"],
                    "createdAt": r["created_at"],
                    "updatedAt": r["updated_at"],
                    "messageCount": r["msg_count"],
                    "running": r["id"] in self.active_tasks,
                }
                for r in rows
            ]

    def create_thread(
        self,
        model: str,
        title: str = "New Ollama Chat",
        system_prompt: str = "",
    ) -> dict[str, Any]:
        """Insert a new empty thread record and return its full representation."""
        tid = str(uuid.uuid4())
        now = _utc_now()
        with self._conn() as conn:
            conn.execute(
                """
                INSERT INTO ollama_threads (id, title, model, system_prompt, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (tid, title, model, system_prompt, now, now),
            )
        return self.get_thread(tid)

    def get_thread(self, thread_id: str) -> dict[str, Any]:
        """Fetch a thread and its messages, appending any in-progress streaming buffer."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM ollama_threads WHERE id = ?",
                (thread_id,),
            ).fetchone()
            if not row:
                raise KeyError("Thread not found")
            msg_rows = conn.execute(
                "SELECT id, role, content, thinking, meta, created_at "
                "FROM ollama_messages WHERE thread_id = ? ORDER BY id ASC",
                (thread_id,),
            ).fetchall()

        messages = [
            {
                "id": m["id"],
                "role": m["role"],
                "content": m["content"],
                "thinking": m["thinking"],
                "meta": json.loads(m["meta"] or "{}"),
                "createdAt": m["created_at"],
            }
            for m in msg_rows
        ]
        # Append uncommitted live output so reconnecting clients see tokens generated so far
        live = self.live_buffers.get(thread_id)
        if live is not None:
            messages.append({
                "role": "assistant",
                "content": live["content"],
                "thinking": live["thinking"],
                "meta": {},
            })

        return {
            "id": row["id"],
            "title": row["title"],
            "model": row["model"],
            "systemPrompt": row["system_prompt"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "messages": messages,
            "running": thread_id in self.active_tasks,
        }

    def update_thread(
        self,
        thread_id: str,
        *,
        model: str | None = None,
        title: str | None = None,
        system_prompt: str | None = None,
    ) -> dict[str, Any]:
        """Update one or more mutable fields on a thread and return the refreshed record."""
        updates: list[str] = []
        params: list[Any] = []
        if model is not None:
            updates.append("model = ?")
            params.append(model)
        if title is not None:
            updates.append("title = ?")
            params.append(title)
        if system_prompt is not None:
            updates.append("system_prompt = ?")
            params.append(system_prompt)
        if updates:
            updates.append("updated_at = ?")
            params.append(_utc_now())
            params.append(thread_id)
            with self._conn() as conn:
                conn.execute(
                    f"UPDATE ollama_threads SET {', '.join(updates)} WHERE id = ?",
                    params,
                )
        return self.get_thread(thread_id)

    def delete_thread(self, thread_id: str) -> None:
        """Stop any running generation on the thread and delete it with all its messages."""
        self.cancel_chat(thread_id)
        with self._conn() as conn:
            conn.execute("DELETE FROM ollama_messages WHERE thread_id = ?", (thread_id,))
            conn.execute("DELETE FROM ollama_threads WHERE id = ?", (thread_id,))

    def _append_message(
        self,
        thread_id: str,
        role: str,
        content: str,
        thinking: str = "",
        meta: dict[str, Any] | None = None,
    ) -> None:
        """Persist a single user or assistant message and bump the thread's updated_at timestamp."""
        now = _utc_now()
        with self._conn() as conn:
            conn.execute(
                """
                INSERT INTO ollama_messages (thread_id, role, content, thinking, meta, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (thread_id, role, content, thinking, json.dumps(meta or {}), now),
            )
            conn.execute(
                "UPDATE ollama_threads SET updated_at = ? WHERE id = ?",
                (now, thread_id),
            )

    async def start_chat(
        self,
        thread_id: str,
        user_text: str,
        model: str | None = None,
        knowledge: str | None = None,
        images: list[dict[str, str]] | None = None,
    ) -> None:
        """Persist the user prompt and launch a background streaming request to Ollama."""
        if thread_id in self.active_tasks:
            raise RuntimeError("Ollama response is already streaming for this thread")

        thread = self.get_thread(thread_id)
        if model and model != thread["model"]:
            thread = self.update_thread(thread_id, model=model)

        clean_images = [
            {
                "name": str(img.get("name") or "image"),
                "mimeType": str(img.get("mimeType") or "image/png"),
                "data": str(img.get("data") or ""),
            }
            for img in (images or [])
            if isinstance(img, dict) and img.get("data")
        ]

        # Auto-title new threads using the opening words of the first prompt
        if not thread["messages"] and thread["title"] == "New Ollama Chat":
            short = " ".join((user_text or "").strip().split())[:52]
            if not short and clean_images:
                short = f"Image: {clean_images[0]['name']}"[:52]
            if short:
                self.update_thread(thread_id, title=short)

        user_meta = {"images": clean_images} if clean_images else {}
        self._append_message(thread_id, "user", user_text, meta=user_meta)
        cancel_ev = asyncio.Event()
        self.cancel_events[thread_id] = cancel_ev
        self.live_buffers[thread_id] = {"content": "", "thinking": ""}

        await self.broadcast({
            "type": "ollama_start",
            "threadId": thread_id,
            "model": thread["model"],
            "userMessage": user_text,
            "images": clean_images,
        })

        task = asyncio.create_task(
            self._stream_reply(thread_id, cancel_ev, knowledge=knowledge or "auto"),
            name=f"ollama-chat-{thread_id[:8]}",
        )
        self.active_tasks[thread_id] = task

    async def regenerate_last(
        self,
        thread_id: str,
        model: str | None = None,
        knowledge: str | None = None,
    ) -> None:
        """Remove the trailing assistant message and regenerate a fresh reply."""
        if thread_id in self.active_tasks:
            raise RuntimeError("Ollama response is already streaming for this thread")

        thread = self.get_thread(thread_id)
        if model and model != thread["model"]:
            thread = self.update_thread(thread_id, model=model)

        committed = [m for m in thread["messages"] if m.get("id") is not None]
        if not committed:
            raise RuntimeError("No messages to regenerate")

        if committed[-1]["role"] == "assistant":
            last_id = committed[-1]["id"]
            with self._conn() as conn:
                conn.execute("DELETE FROM ollama_messages WHERE id = ?", (last_id,))
            committed = committed[:-1]

        if not committed or committed[-1]["role"] != "user":
            raise RuntimeError("No user prompt found to regenerate from")

        cancel_ev = asyncio.Event()
        self.cancel_events[thread_id] = cancel_ev
        self.live_buffers[thread_id] = {"content": "", "thinking": ""}

        await self.broadcast({
            "type": "ollama_regenerate",
            "threadId": thread_id,
            "model": thread["model"],
        })

        task = asyncio.create_task(
            self._stream_reply(thread_id, cancel_ev, knowledge=knowledge or "auto"),
            name=f"ollama-regen-{thread_id[:8]}",
        )
        self.active_tasks[thread_id] = task

    def cancel_chat(self, thread_id: str) -> None:
        """Request early termination of an active Ollama streaming task."""
        ev = self.cancel_events.get(thread_id)
        if ev:
            ev.set()

    async def list_knowledge(self) -> list[dict[str, str]]:
        """Fetch available Knowledge Base collections from Open WebUI."""
        if not (self.openwebui_url and self.openwebui_api_key):
            return []
        try:
            async with httpx.AsyncClient(timeout=6.0) as client:
                r = await client.get(
                    f"{self.openwebui_url}/api/v1/knowledge/",
                    headers={"Authorization": f"Bearer {self.openwebui_api_key}"},
                )
                r.raise_for_status()
                raw = r.json()
                items = raw.get("items") if isinstance(raw, dict) else raw
                out = []
                for item in items or []:
                    if isinstance(item, dict) and item.get("id") and item.get("name"):
                        out.append({
                            "id": str(item["id"]),
                            "name": str(item["name"]),
                            "description": str(item.get("description") or ""),
                        })
                out.sort(key=lambda x: x["name"].lower())
                return out
        except Exception:
            return []

    async def _fetch_openwebui_knowledge(
        self, client: httpx.AsyncClient, model_name: str
    ) -> list[dict[str, str]]:
        """Look up knowledge collections attached to a model in Open WebUI."""
        try:
            r = await client.get(
                f"{self.openwebui_url}/api/models",
                headers={"Authorization": f"Bearer {self.openwebui_api_key}"},
                timeout=8.0,
            )
            r.raise_for_status()
            for item in r.json().get("data") or []:
                if item.get("id") == model_name:
                    kb = ((item.get("info") or {}).get("meta") or {}).get("knowledge") or []
                    return [
                        {"type": c.get("type", "collection"), "id": c["id"]}
                        for c in kb
                        if isinstance(c, dict) and c.get("id")
                    ]
        except Exception:
            pass
        return []

    async def list_kiwix_archives(self) -> list[dict[str, Any]]:
        """Fetch loaded offline ZIM archive metadata from kiwix-tool."""
        if not self.kiwix_url:
            return []
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get(f"{self.kiwix_url}/archives")
                r.raise_for_status()
                items = r.json()
                out: list[dict[str, Any]] = []
                for item in items or []:
                    if isinstance(item, dict) and item.get("book"):
                        out.append({
                            "book": str(item["book"]),
                            "title": str(item.get("title") or item["book"]),
                            "articleCount": item.get("article_count"),
                        })
                return out
        except Exception:
            return []

    async def _fetch_kiwix_context(
        self,
        client: httpx.AsyncClient,
        query: str,
        book: str | None = None,
    ) -> tuple[str, list[str]]:
        """Retrieve cleaned offline Kiwix article excerpts for a user query."""
        if not self.kiwix_url or not query.strip():
            return "", []
        params: dict[str, Any] = {
            "query": query.strip()[:300],
            "max_articles": 2,
            "max_chars_per_article": 3500,
        }
        if book:
            params["book"] = book
        try:
            r = await client.get(f"{self.kiwix_url}/context", params=params, timeout=15.0)
            r.raise_for_status()
            data = r.json()
            ctx = str(data.get("context") or "").strip()
            sources: list[str] = []
            for s in data.get("sources") or []:
                if not isinstance(s, dict):
                    continue
                arch = s.get("archive_title") or s.get("book") or "Kiwix"
                title = s.get("title") or s.get("path") or ""
                label = f"Kiwix: {arch} — {title}" if title else f"Kiwix: {arch}"
                if label not in sources:
                    sources.append(label)
            return ctx, sources
        except Exception:
            return "", []

    @staticmethod
    def _latest_user_text(messages: list[dict[str, Any]]) -> str:
        for m in reversed(messages):
            if m.get("role") != "user":
                continue
            c = m.get("content")
            if isinstance(c, str) and c.strip():
                return c.strip()
            if isinstance(c, list):
                parts = [p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text"]
                joined = " ".join(p.strip() for p in parts if p.strip())
                if joined:
                    return joined
        return ""

    async def _stream_reply(self, thread_id: str, cancel_ev: asyncio.Event, knowledge: str = "auto") -> None:
        """Stream reply chunks from Open WebUI (with RAG) or raw Ollama /api/chat."""
        thread = self.get_thread(thread_id)
        use_openwebui = bool(self.openwebui_url and self.openwebui_api_key)
        ollama_msgs: list[dict[str, Any]] = []
        if thread["systemPrompt"].strip():
            ollama_msgs.append({"role": "system", "content": thread["systemPrompt"].strip()})
        # Include only committed SQLite messages (skip the transient live assistant stub)
        for m in thread["messages"]:
            if m.get("id") is None:
                continue
            imgs = (m.get("meta") or {}).get("images") or []
            if m["role"] == "user" and imgs:
                text_body = m["content"] or "Please inspect the attached image(s)."
                if use_openwebui:
                    parts: list[dict[str, Any]] = [{"type": "text", "text": text_body}]
                    for img in imgs:
                        mime = img.get("mimeType") or "image/png"
                        b64 = img.get("data") or ""
                        if b64:
                            parts.append({
                                "type": "image_url",
                                "image_url": {"url": f"data:{mime};base64,{b64}"},
                            })
                    ollama_msgs.append({"role": "user", "content": parts})
                else:
                    ollama_msgs.append({
                        "role": "user",
                        "content": text_body,
                        "images": [img["data"] for img in imgs if img.get("data")],
                    })
            else:
                ollama_msgs.append({"role": m["role"], "content": m["content"]})

        content_acc = ""
        thinking_acc = ""
        meta: dict[str, Any] = {"model": thread["model"]}
        error: str | None = None

        try:
            # Disable read timeout because large local models may take a while to load into VRAM
            timeout = httpx.Timeout(connect=10.0, read=None, write=30.0, pool=10.0)
            async with httpx.AsyncClient(timeout=timeout) as client:
                kb_mode = (knowledge or "auto").strip()
                is_kiwix_mode = kb_mode == "kiwix" or kb_mode.startswith("kiwix:")
                kiwix_sources: list[str] = []
                if is_kiwix_mode and self.kiwix_url:
                    kiwix_book = kb_mode.split(":", 1)[1].strip() if ":" in kb_mode else None
                    user_query = self._latest_user_text(ollama_msgs)
                    kiwix_ctx, kiwix_sources = await self._fetch_kiwix_context(
                        client, user_query, book=kiwix_book or None
                    )
                    if kiwix_ctx:
                        kiwix_sys = (
                            "Use the following offline Kiwix ZIM archive excerpts as your primary "
                            "factual reference for answering the user. Cite the relevant source "
                            "title(s), and say clearly if the excerpts do not cover part of the question.\n\n"
                            + kiwix_ctx
                        )
                        if ollama_msgs and ollama_msgs[0].get("role") == "system":
                            ollama_msgs[0] = {
                                "role": "system",
                                "content": f"{ollama_msgs[0][content]}\n\n{kiwix_sys}",
                            }
                        else:
                            ollama_msgs.insert(0, {"role": "system", "content": kiwix_sys})

                if self.openwebui_url and self.openwebui_api_key:
                    kb_name_map: dict[str, str] = {}
                    if kb_mode == "none" or is_kiwix_mode:
                        kb_files = []
                    elif kb_mode == "all":
                        all_kbs = await self.list_knowledge()
                        kb_name_map = {c["id"]: c["name"] for c in all_kbs}
                        kb_files = [{"type": "collection", "id": c["id"]} for c in all_kbs]
                    elif kb_mode == "auto":
                        kb_files = await self._fetch_openwebui_knowledge(client, thread["model"])
                    else:
                        kb_files = [{"type": "collection", "id": kb_mode}]

                    payload: dict[str, Any] = {
                        "model": thread["model"],
                        "messages": ollama_msgs,
                        "stream": True,
                    }
                    if kb_files:
                        payload["files"] = kb_files
                        meta["ragCollections"] = len(kb_files)
                    meta["knowledgeMode"] = kb_mode

                    first_tok_ts: float | None = None
                    source_names: list[str] = list(kiwix_sources)
                    usage_info: dict[str, Any] = {}

                    async with client.stream(
                        "POST",
                        f"{self.openwebui_url}/api/chat/completions",
                        headers={"Authorization": f"Bearer {self.openwebui_api_key}"},
                        json=payload,
                    ) as resp:
                        resp.raise_for_status()
                        async for line in resp.aiter_lines():
                            if cancel_ev.is_set():
                                meta["cancelled"] = True
                                break
                            line = line.strip()
                            if not line.startswith("data:"):
                                continue
                            data_str = line[5:].strip()
                            if not data_str or data_str == "[DONE]":
                                break
                            chunk = json.loads(data_str)

                            if chunk.get("sources"):
                                for src in chunk["sources"]:
                                    if not isinstance(src, dict):
                                        continue
                                    found_any = False
                                    for md in src.get("metadata") or []:
                                        if not isinstance(md, dict):
                                            continue
                                        doc_name = md.get("name") or md.get("source") or ""
                                        if doc_name:
                                            found_any = True
                                            if doc_name not in source_names:
                                                source_names.append(doc_name)
                                    if not found_any:
                                        s_obj = src.get("source") or {}
                                        fallback = s_obj.get("name") or kb_name_map.get(s_obj.get("id", ""), "")
                                        if fallback and fallback not in source_names:
                                            source_names.append(fallback)

                            if chunk.get("usage"):
                                usage_info = chunk["usage"]

                            for ch in chunk.get("choices") or []:
                                delta = ch.get("delta") or {}
                                think_delta = (
                                    delta.get("reasoning_content")
                                    or delta.get("reasoning")
                                    or ""
                                )
                                text_delta = delta.get("content") or ""
                                if (think_delta or text_delta) and first_tok_ts is None:
                                    first_tok_ts = time.monotonic()
                                if think_delta:
                                    thinking_acc += think_delta
                                    self.live_buffers[thread_id]["thinking"] = thinking_acc
                                if text_delta:
                                    content_acc += text_delta
                                    self.live_buffers[thread_id]["content"] = content_acc
                                if think_delta or text_delta:
                                    await self.broadcast({
                                        "type": "ollama_chunk",
                                        "threadId": thread_id,
                                        "content": text_delta,
                                        "thinking": think_delta,
                                    })

                    if source_names and content_acc and not meta.get("cancelled"):
                        meta["sources"] = source_names
                        footer = "\n\n---\n**Sources:** " + ", ".join(source_names)
                        content_acc += footer
                        self.live_buffers[thread_id]["content"] = content_acc
                        await self.broadcast({
                            "type": "ollama_chunk",
                            "threadId": thread_id,
                            "content": footer,
                            "thinking": "",
                        })

                    eval_count = (
                        usage_info.get("completion_tokens")
                        or usage_info.get("eval_count")
                        or 0
                    )
                    eval_dur = usage_info.get("eval_duration") or 0
                    if eval_count:
                        meta["tokens"] = eval_count
                        if eval_dur:
                            meta["tokPerSec"] = round(eval_count / (eval_dur / 1e9), 1)
                        elif first_tok_ts is not None:
                            elapsed = max(time.monotonic() - first_tok_ts, 0.05)
                            meta["tokPerSec"] = round(eval_count / elapsed, 1)
                else:
                    async with client.stream(
                        "POST",
                        f"{self.base_url}/api/chat",
                        json={
                            "model": thread["model"],
                            "messages": ollama_msgs,
                            "stream": True,
                        },
                    ) as resp:
                        resp.raise_for_status()
                        async for line in resp.aiter_lines():
                            if cancel_ev.is_set():
                                meta["cancelled"] = True
                                break
                            if not line.strip():
                                continue
                            chunk = json.loads(line)
                            msg = chunk.get("message") or {}
                            think_delta = msg.get("thinking") or ""
                            text_delta = msg.get("content") or ""
                            if think_delta:
                                thinking_acc += think_delta
                                self.live_buffers[thread_id]["thinking"] = thinking_acc
                            if text_delta:
                                content_acc += text_delta
                                self.live_buffers[thread_id]["content"] = content_acc
                            if think_delta or text_delta:
                                await self.broadcast({
                                    "type": "ollama_chunk",
                                    "threadId": thread_id,
                                    "content": text_delta,
                                    "thinking": think_delta,
                                })
                            if chunk.get("done"):
                                eval_count = chunk.get("eval_count") or 0
                                eval_dur = chunk.get("eval_duration") or 0
                                if eval_count and eval_dur:
                                    meta["tokens"] = eval_count
                                    meta["tokPerSec"] = round(eval_count / (eval_dur / 1e9), 1)
                                break
                    if kiwix_sources and content_acc and not meta.get("cancelled"):
                        meta["sources"] = kiwix_sources
                        footer = "\n\n---\n**Sources:** " + ", ".join(kiwix_sources)
                        content_acc += footer
                        self.live_buffers[thread_id]["content"] = content_acc
                        await self.broadcast({
                            "type": "ollama_chunk",
                            "threadId": thread_id,
                            "content": footer,
                            "thinking": "",
                        })
        except Exception as exc:
            error = str(exc)
        finally:
            self.live_buffers.pop(thread_id, None)
            self.cancel_events.pop(thread_id, None)
            self.active_tasks.pop(thread_id, None)

            if content_acc or thinking_acc:
                self._append_message(thread_id, "assistant", content_acc, thinking_acc, meta)

            updated = self.get_thread(thread_id)
            running_models = await self.list_running()
            await self.broadcast({
                "type": "ollama_done",
                "threadId": thread_id,
                "meta": meta,
                "error": error,
                "title": updated["title"],
                "runningModels": running_models,
            })
