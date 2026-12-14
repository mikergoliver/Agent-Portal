"""SQLite-backed Ollama thread store and streaming chat client.

Persists local LLM conversations in SQLite (``data/portal.db`` by default) and
streams responses from an Ollama HTTP API endpoint (``/api/tags`` and
``/api/chat``), broadcasting live deltas over the portal's WebSocket hub.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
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

    def __init__(self, db_path: Path, base_url: str, broadcast: BroadcastFn):
        self.db_path = db_path
        self.base_url = base_url.rstrip("/")
        self.broadcast = broadcast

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
    ) -> None:
        """Persist the user prompt and launch a background streaming request to Ollama."""
        if thread_id in self.active_tasks:
            raise RuntimeError("Ollama response is already streaming for this thread")

        thread = self.get_thread(thread_id)
        if model and model != thread["model"]:
            thread = self.update_thread(thread_id, model=model)

        # Auto-title new threads using the opening words of the first prompt
        if not thread["messages"] and thread["title"] == "New Ollama Chat":
            short = " ".join(user_text.strip().split())[:52]
            if short:
                self.update_thread(thread_id, title=short)

        self._append_message(thread_id, "user", user_text)
        cancel_ev = asyncio.Event()
        self.cancel_events[thread_id] = cancel_ev
        self.live_buffers[thread_id] = {"content": "", "thinking": ""}

        await self.broadcast({
            "type": "ollama_start",
            "threadId": thread_id,
            "model": thread["model"],
            "userMessage": user_text,
        })

        task = asyncio.create_task(
            self._stream_reply(thread_id, cancel_ev),
            name=f"ollama-chat-{thread_id[:8]}",
        )
        self.active_tasks[thread_id] = task

    def cancel_chat(self, thread_id: str) -> None:
        """Request early termination of an active Ollama streaming task."""
        ev = self.cancel_events.get(thread_id)
        if ev:
            ev.set()

    async def _stream_reply(self, thread_id: str, cancel_ev: asyncio.Event) -> None:
        """Stream NDJSON chunks from Ollama ``/api/chat``, broadcast them, and persist the final reply."""
        thread = self.get_thread(thread_id)
        ollama_msgs: list[dict[str, str]] = []
        if thread["systemPrompt"].strip():
            ollama_msgs.append({"role": "system", "content": thread["systemPrompt"].strip()})
        # Include only committed SQLite messages (skip the transient live assistant stub)
        for m in thread["messages"]:
            if m.get("id") is not None:
                ollama_msgs.append({"role": m["role"], "content": m["content"]})

        content_acc = ""
        thinking_acc = ""
        meta: dict[str, Any] = {"model": thread["model"]}
        error: str | None = None

        try:
            # Disable read timeout because large local models may take a while to load into VRAM
            timeout = httpx.Timeout(connect=10.0, read=None, write=30.0, pool=10.0)
            async with httpx.AsyncClient(timeout=timeout) as client:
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
        except Exception as exc:
            error = str(exc)
        finally:
            self.live_buffers.pop(thread_id, None)
            self.cancel_events.pop(thread_id, None)
            self.active_tasks.pop(thread_id, None)

            if content_acc or thinking_acc:
                self._append_message(thread_id, "assistant", content_acc, thinking_acc, meta)

            updated = self.get_thread(thread_id)
            await self.broadcast({
                "type": "ollama_done",
                "threadId": thread_id,
                "meta": meta,
                "error": error,
                "title": updated["title"],
            })
