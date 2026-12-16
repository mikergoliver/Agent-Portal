"""Antigravity Agent Client Protocol (ACP) subprocess manager.

Each configured host gets one ``ACPHostClient`` instance that spawns and
maintains a persistent ``agy acp`` process (either locally or over SSH) using
newline-delimited JSON-RPC 2.0 over stdin/stdout.

Key responsibilities:
- Correlate client->server JSON-RPC requests/responses with asyncio Futures.
- Capture server->client ``session/request_permission`` RPC calls and expose
  them to browser clients for interactive Allow/Deny (or optional per-session
  auto-approval).
- Buffer ``session/update`` replay notifications during ``session/load`` so
  historical sessions collapse cleanly into chat messages without spamming live
  WebSocket listeners.
- Maintain an in-memory buffer of active turns so mobile/PWA clients that sleep
  or reconnect mid-turn recover the full in-progress output immediately.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any, Awaitable, Callable

log = logging.getLogger("agy-portal.acp")

BroadcastFn = Callable[[dict[str, Any]], Awaitable[None]]


def _extract_tool_output(update: dict[str, Any]) -> str:
    """Extract a readable text output string from an ACP tool_call/tool_call_update payload."""
    raw = update.get("rawOutput")
    if isinstance(raw, dict):
        out = raw.get("output") or raw.get("content") or raw.get("text")
        if isinstance(out, str) and out:
            return out
    elif isinstance(raw, str) and raw:
        return raw

    content = update.get("content")
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if not isinstance(item, dict):
                continue
            inner = item.get("content")
            if isinstance(inner, dict) and isinstance(inner.get("text"), str):
                parts.append(inner["text"])
            elif isinstance(item.get("text"), str):
                parts.append(item["text"])
        if parts:
            return "\n".join(parts)
    return ""


def _normalize_tool_call(
    update: dict[str, Any],
    existing: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Merge an ACP tool call update into a uniform dictionary for the UI."""
    tc = (
        dict(existing)
        if existing
        else {
            "toolCallId": update.get("toolCallId", ""),
            "name": update.get("name", "tool"),
            "title": update.get("title") or update.get("name") or "Tool call",
            "kind": update.get("kind", "other"),
            "status": update.get("status", "in_progress"),
            "args": update.get("args") or update.get("rawInput") or {},
            "output": "",
        }
    )
    if update.get("name"):
        tc["name"] = update["name"]
    if update.get("title"):
        tc["title"] = update["title"]
    if update.get("kind"):
        tc["kind"] = update["kind"]
    if update.get("status"):
        tc["status"] = update["status"]
    if update.get("args") or update.get("rawInput"):
        tc["args"] = update.get("args") or update.get("rawInput")

    out = _extract_tool_output(update)
    if out:
        tc["output"] = out
    return tc


def normalize_updates_to_messages(updates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collapse a stream of replayed ACP ``session/update`` events into chat messages.

    Consecutive user chunks merge into a single user message; assistant thought
    chunks, text chunks, and tool calls merge into a single assistant turn
    until the next user message begins.
    """
    messages: list[dict[str, Any]] = []

    def ensure_assistant() -> dict[str, Any]:
        if not messages or messages[-1]["role"] != "assistant":
            messages.append({
                "role": "assistant",
                "content": "",
                "thinking": "",
                "toolCalls": [],
            })
        return messages[-1]

    for upd in updates:
        utype = upd.get("sessionUpdate")
        if utype == "user_message_chunk":
            content = upd.get("content") or {}
            if not isinstance(content, dict):
                continue
            ctype = content.get("type", "text")
            if ctype == "image" and content.get("data"):
                img_obj = {
                    "mimeType": content.get("mimeType") or "image/png",
                    "data": content["data"],
                    "name": content.get("name") or "image",
                }
                if not messages or messages[-1]["role"] != "user":
                    messages.append({"role": "user", "content": "", "images": [img_obj]})
                else:
                    messages[-1].setdefault("images", []).append(img_obj)
                continue
            text = content.get("text", "")
            if not text:
                continue
            if not messages or messages[-1]["role"] != "user":
                messages.append({"role": "user", "content": text})
            else:
                messages[-1]["content"] += text

        elif utype == "agent_thought_chunk":
            content = upd.get("content") or {}
            text = content.get("text", "") if isinstance(content, dict) else ""
            if text:
                msg = ensure_assistant()
                msg["thinking"] += text

        elif utype == "agent_message_chunk":
            content = upd.get("content") or {}
            text = content.get("text", "") if isinstance(content, dict) else ""
            if text:
                msg = ensure_assistant()
                msg["content"] += text

        elif utype in ("tool_call", "tool_call_update"):
            msg = ensure_assistant()
            tc_id = upd.get("toolCallId", "")
            found_idx = None
            for i, existing in enumerate(msg["toolCalls"]):
                if tc_id and existing.get("toolCallId") == tc_id:
                    found_idx = i
                    break
            if found_idx is not None:
                msg["toolCalls"][found_idx] = _normalize_tool_call(upd, msg["toolCalls"][found_idx])
            else:
                msg["toolCalls"].append(_normalize_tool_call(upd))

    return messages


class ACPHostClient:
    """Manages one persistent ``agy acp`` subprocess (local or over SSH)."""

    def __init__(self, host_cfg: dict[str, Any], broadcast: BroadcastFn):
        self.cfg = host_cfg
        self.host_id: str = host_cfg["id"]
        self.broadcast = broadcast

        # Subprocess & I/O reader task handles
        self.proc: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task | None = None
        self._stderr_task: asyncio.Task | None = None
        self._connect_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()

        # JSON-RPC 2.0 request correlation table (id -> Future)
        self._next_id = 1
        self._pending: dict[Any, asyncio.Future] = {}
        self.initialized = False
        self.agent_info: dict[str, Any] = {}
        self.last_error: str | None = None
        self.stderr_tail: list[str] = []

        # In-process session caches for seamless WebSocket reconnects mid-turn
        self.session_meta: dict[str, dict[str, Any]] = {}
        self.session_messages: dict[str, list[dict[str, Any]]] = {}
        self.session_auto_approve: dict[str, bool] = {}
        self.active_turns: dict[str, asyncio.Task] = {}
        self.live_turns: dict[str, dict[str, Any]] = {}
        # Session IDs currently replaying history inside session/load
        self._loading_buffers: dict[str, list[dict[str, Any]]] = {}

        # Pending server->client permission requests: perm_id -> internal record
        self.pending_permissions: dict[str, dict[str, Any]] = {}

    def is_connected(self) -> bool:
        """Return True when the ACP subprocess is running and initialized."""
        return (
            self.proc is not None
            and self.proc.returncode is None
            and self.initialized
        )

    def get_status(self) -> dict[str, Any]:
        """Return a JSON-serializable status snapshot for /api/health and WS broadcasts."""
        return {
            "id": self.host_id,
            "label": self.cfg["label"],
            "subtitle": self.cfg["subtitle"],
            "accent": self.cfg["accent"],
            "defaultCwd": self.cfg["default_cwd"],
            "quickCwds": self.cfg["quick_cwds"],
            "connected": self.is_connected(),
            "agentInfo": self.agent_info,
            "lastError": self.last_error,
            "activeTurns": list(self.active_turns.keys()),
            "pendingPermissions": [
                self._public_permission(p) for p in self.pending_permissions.values()
            ],
        }

    def _public_permission(self, rec: dict[str, Any]) -> dict[str, Any]:
        """Strip internal JSON-RPC routing fields before sending a permission to the UI."""
        return {
            "permId": rec["permId"],
            "host": self.host_id,
            "sessionId": rec["sessionId"],
            "toolCall": rec["toolCall"],
            "options": rec["options"],
            "createdAt": rec["createdAt"],
        }

    # ---------- Process Lifecycle ----------

    async def ensure_connected(self) -> None:
        """Lazily spawn and initialize the ACP subprocess if not already connected."""
        if self.is_connected():
            return
        async with self._connect_lock:
            if self.is_connected():
                return
            await self._start_process()

    async def reconnect(self) -> dict[str, Any]:
        """Force-restart the ACP subprocess and return the refreshed host status."""
        async with self._connect_lock:
            await self._teardown("Reconnecting on user request")
            await self._start_process()
        return self.get_status()

    async def shutdown(self) -> None:
        """Cleanly terminate the ACP subprocess during server shutdown."""
        async with self._connect_lock:
            await self._teardown("Server shutting down")

    async def _start_process(self) -> None:
        """Spawn the configured command, start stdio readers, and run the ACP handshake."""
        await self._teardown("Restarting ACP process")
        self.last_error = None
        self.stderr_tail.clear()

        log.info("[%s] Spawning ACP process: %s", self.host_id, " ".join(self.cfg["cmd"]))
        # Use a 16 MiB readline buffer so large tool outputs or session replays never truncate
        self.proc = await asyncio.create_subprocess_exec(
            *self.cfg["cmd"],
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=16 * 1024 * 1024,
        )
        self._reader_task = asyncio.create_task(self._read_stdout(), name=f"acp-out-{self.host_id}")
        self._stderr_task = asyncio.create_task(self._read_stderr(), name=f"acp-err-{self.host_id}")

        try:
            res = await self._send_request(
                "initialize",
                {"protocolVersion": 1, "clientCapabilities": {}},
                timeout=25.0,
            )
            self.agent_info = res.get("agentInfo", {})
            self.initialized = True
            self.last_error = None
            log.info("[%s] ACP ready: %s", self.host_id, self.agent_info)
            await self.broadcast({
                "type": "host_status",
                "host": self.host_id,
                "status": self.get_status(),
            })
        except Exception as exc:
            self.last_error = f"ACP initialize failed: {exc}"
            if self.stderr_tail:
                self.last_error += " | " + " / ".join(self.stderr_tail[-3:])
            log.error("[%s] %s", self.host_id, self.last_error)
            await self._teardown(self.last_error)
            raise RuntimeError(self.last_error) from exc

    async def _teardown(self, reason: str) -> None:
        """Stop reader tasks, terminate the subprocess, and fail pending RPC/permission waits."""
        self.initialized = False
        proc = self.proc
        self.proc = None

        for task in (self._reader_task, self._stderr_task):
            if task and not task.done():
                task.cancel()
        self._reader_task = None
        self._stderr_task = None

        if proc and proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_exception(RuntimeError(reason))
        self._pending.clear()

        # Notify connected browsers so stale permission cards disappear immediately
        for perm_id, rec in list(self.pending_permissions.items()):
            self.pending_permissions.pop(perm_id, None)
            await self.broadcast({
                "type": "permission_resolved",
                "host": self.host_id,
                "sessionId": rec["sessionId"],
                "permId": perm_id,
                "optionId": "cancelled",
            })

    # ---------- JSON-RPC 2.0 Transport ----------

    async def _write_json(self, obj: dict[str, Any]) -> None:
        """Serialize a JSON-RPC message as one NDJSON line and write it to subprocess stdin."""
        if not self.proc or not self.proc.stdin:
            raise RuntimeError(f"ACP process for {self.host_id} is not running")
        data = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
        async with self._write_lock:
            self.proc.stdin.write(data)
            await self.proc.stdin.drain()

    async def _send_request(
        self,
        method: str,
        params: dict[str, Any],
        timeout: float | None = 60.0,
    ) -> dict[str, Any]:
        """Send a JSON-RPC request and await its matching response by ID."""
        req_id = self._next_id
        self._next_id += 1
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        self._pending[req_id] = fut

        try:
            await self._write_json({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": method,
                "params": params,
            })
            if timeout is not None:
                return await asyncio.wait_for(fut, timeout=timeout)
            return await fut
        finally:
            self._pending.pop(req_id, None)

    async def _send_notification(self, method: str, params: dict[str, Any]) -> None:
        """Send a fire-and-forget JSON-RPC notification (no ID, no response expected)."""
        await self._write_json({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        })

    async def _read_stderr(self) -> None:
        """Keep a rolling tail of stderr lines for diagnostics if initialization fails."""
        assert self.proc and self.proc.stderr
        try:
            while True:
                line = await self.proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if text:
                    self.stderr_tail.append(text)
                    if len(self.stderr_tail) > 30:
                        self.stderr_tail.pop(0)
                    log.debug("[%s stderr] %s", self.host_id, text)
        except asyncio.CancelledError:
            pass

    async def _read_stdout(self) -> None:
        """Read NDJSON frames from ACP stdout and dispatch responses, requests, and updates."""
        assert self.proc and self.proc.stdout
        try:
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    log.warning("[%s] Non-JSON stdout line: %s", self.host_id, line[:200])
                    continue
                await self._handle_message(msg)
        except asyncio.CancelledError:
            return
        except Exception as exc:
            log.exception("[%s] stdout reader crashed: %s", self.host_id, exc)
            self.last_error = str(exc)
        finally:
            # If the process exited unexpectedly (not via _teardown), notify all browsers
            if self.proc is not None:
                rc = self.proc.returncode
                self.initialized = False
                self.last_error = self.last_error or f"ACP process exited (code={rc})"
                for fut in list(self._pending.values()):
                    if not fut.done():
                        fut.set_exception(RuntimeError(self.last_error))
                self._pending.clear()
                await self.broadcast({
                    "type": "host_status",
                    "host": self.host_id,
                    "status": self.get_status(),
                })

    async def _handle_message(self, msg: dict[str, Any]) -> None:
        """Route an incoming JSON-RPC frame based on presence of ``id`` and ``method``."""
        has_id = "id" in msg and msg["id"] is not None
        has_method = "method" in msg

        if has_id and has_method:
            # Server -> client RPC request (e.g. session/request_permission)
            await self._handle_server_request(msg)
        elif has_id:
            # Response to a client -> server request
            fut = self._pending.get(msg["id"])
            if fut and not fut.done():
                if "error" in msg and msg["error"]:
                    err = msg["error"]
                    err_msg = err.get("message", str(err)) if isinstance(err, dict) else str(err)
                    fut.set_exception(RuntimeError(err_msg))
                else:
                    fut.set_result(msg.get("result", {}))
        elif has_method:
            # Server -> client notification (e.g. session/update)
            await self._handle_notification(msg)

    async def _handle_server_request(self, msg: dict[str, Any]) -> None:
        """Handle interactive requests initiated by the ACP agent process."""
        method = msg.get("method")
        rpc_id = msg.get("id")
        params = msg.get("params") or {}

        if method == "session/request_permission":
            session_id = params.get("sessionId", "")
            tool_call = params.get("toolCall") or {}
            options = params.get("options") or []

            # Auto-approve immediately if the user enabled auto-approve for this session
            if self.session_auto_approve.get(session_id, False):
                chosen = None
                for opt in options:
                    if opt.get("kind") in ("allow_once", "allow_always") or opt.get("optionId") == "allow":
                        chosen = opt.get("optionId")
                        break
                if chosen is None and options:
                    chosen = options[0].get("optionId", "allow")
                await self._write_json({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {"outcome": {"outcome": "selected", "optionId": chosen or "allow"}},
                })
                return

            # Otherwise park the request and broadcast an interactive approval card to the UI
            perm_id = str(uuid.uuid4())
            rec = {
                "permId": perm_id,
                "rpcId": rpc_id,
                "sessionId": session_id,
                "toolCall": _normalize_tool_call(tool_call),
                "options": options,
                "createdAt": time.time(),
            }
            self.pending_permissions[perm_id] = rec
            await self.broadcast({
                "type": "permission_request",
                "host": self.host_id,
                "permission": self._public_permission(rec),
            })
            return

        # Reject unsupported server->client RPC methods per JSON-RPC 2.0
        await self._write_json({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "error": {"code": -32601, "message": f"Method not supported by portal: {method}"},
        })

    async def _handle_notification(self, msg: dict[str, Any]) -> None:
        """Process ``session/update`` notifications, updating buffers and broadcasting to browsers."""
        if msg.get("method") != "session/update":
            return
        params = msg.get("params") or {}
        session_id = params.get("sessionId", "")
        update = params.get("update") or {}
        utype = update.get("sessionUpdate")

        # During session/load, capture replayed history quietly instead of streaming live
        if session_id in self._loading_buffers:
            self._loading_buffers[session_id].append(update)
            return

        # Keep cached session metadata synchronized
        meta = self.session_meta.setdefault(session_id, {})
        if utype == "session_info_update" and update.get("title"):
            meta["title"] = update["title"]
        elif utype == "usage_update":
            meta["usage"] = {"used": update.get("used", 0), "size": update.get("size", 0)}
        elif utype == "available_commands_update":
            meta["commands"] = update.get("availableCommands", [])

        # Accumulate into the active turn buffer so reconnecting clients don't lose output
        live = self.live_turns.get(session_id)
        if live is not None:
            if utype == "agent_thought_chunk":
                text = (update.get("content") or {}).get("text", "")
                if text:
                    live["thinking"] += text
            elif utype == "agent_message_chunk":
                text = (update.get("content") or {}).get("text", "")
                if text:
                    live["content"] += text
            elif utype in ("tool_call", "tool_call_update"):
                tc_id = update.get("toolCallId", "")
                idx = next(
                    (i for i, tc in enumerate(live["toolCalls"]) if tc_id and tc.get("toolCallId") == tc_id),
                    None,
                )
                if idx is not None:
                    live["toolCalls"][idx] = _normalize_tool_call(update, live["toolCalls"][idx])
                else:
                    live["toolCalls"].append(_normalize_tool_call(update))

        # Broadcast normalized event to every connected browser tab
        payload_update = update
        if utype in ("tool_call", "tool_call_update"):
            payload_update = {
                "sessionUpdate": utype,
                "toolCall": _normalize_tool_call(update),
            }
        await self.broadcast({
            "type": "acp_update",
            "host": self.host_id,
            "sessionId": session_id,
            "update": payload_update,
        })

    # ---------- High-Level Session Operations ----------

    async def list_sessions(self, cwd: str | None = None) -> list[dict[str, Any]]:
        """Query ``session/list`` on the remote/local ACP agent."""
        await self.ensure_connected()
        params: dict[str, Any] = {}
        if cwd:
            params["cwd"] = cwd
        res = await self._send_request("session/list", params, timeout=20.0)
        return res.get("sessions") or []

    async def new_session(self, cwd: str | None = None) -> dict[str, Any]:
        """Create a brand-new ACP session and initialize local tracking state."""
        await self.ensure_connected()
        use_cwd = cwd or self.cfg["default_cwd"]
        res = await self._send_request(
            "session/new",
            {"cwd": use_cwd, "mcpServers": []},
            timeout=25.0,
        )
        sid = res["sessionId"]
        self.session_meta[sid] = {
            "sessionId": sid,
            "cwd": use_cwd,
            "title": "New Session",
            "configOptions": res.get("configOptions", []),
            "models": res.get("models", {}),
            "modes": res.get("modes", {}),
            "usage": {},
        }
        self.session_messages[sid] = []
        return self._session_snapshot(sid)

    async def load_session(self, session_id: str, cwd: str | None = None) -> dict[str, Any]:
        """Load a saved ACP session and return its normalized history and metadata.

        If the session is currently mid-turn, returns the live in-memory
        snapshot immediately without disrupting the running prompt.
        """
        await self.ensure_connected()
        use_cwd = cwd or self.session_meta.get(session_id, {}).get("cwd") or self.cfg["default_cwd"]

        if session_id in self.active_turns and session_id in self.session_messages:
            return self._session_snapshot(session_id)

        self._loading_buffers[session_id] = []
        try:
            res = await self._send_request(
                "session/load",
                {"sessionId": session_id, "cwd": use_cwd, "mcpServers": []},
                timeout=30.0,
            )
            replayed = self._loading_buffers.pop(session_id, [])
        except Exception:
            self._loading_buffers.pop(session_id, None)
            raise

        messages = normalize_updates_to_messages(replayed)
        meta = self.session_meta.setdefault(session_id, {})
        meta.update({
            "sessionId": session_id,
            "cwd": use_cwd,
            "configOptions": res.get("configOptions", meta.get("configOptions", [])),
            "models": res.get("models", meta.get("models", {})),
            "modes": res.get("modes", meta.get("modes", {})),
        })
        for upd in replayed:
            if upd.get("sessionUpdate") == "session_info_update" and upd.get("title"):
                meta["title"] = upd["title"]
            elif upd.get("sessionUpdate") == "usage_update":
                meta["usage"] = {"used": upd.get("used", 0), "size": upd.get("size", 0)}
            elif upd.get("sessionUpdate") == "available_commands_update":
                meta["commands"] = upd.get("availableCommands", [])

        self.session_messages[session_id] = messages
        return self._session_snapshot(session_id)

    def _session_snapshot(self, session_id: str) -> dict[str, Any]:
        """Assemble the complete UI snapshot for a session, including any live turn tail."""
        meta = self.session_meta.get(session_id, {"sessionId": session_id})
        msgs = list(self.session_messages.get(session_id, []))
        live = self.live_turns.get(session_id)
        if live is not None:
            msgs.append(dict(live))
        pending = [
            self._public_permission(p)
            for p in self.pending_permissions.values()
            if p["sessionId"] == session_id
        ]
        return {
            "host": self.host_id,
            "sessionId": session_id,
            "cwd": meta.get("cwd", self.cfg["default_cwd"]),
            "title": meta.get("title", "Session"),
            "configOptions": meta.get("configOptions", []),
            "models": meta.get("models", {}),
            "modes": meta.get("modes", {}),
            "usage": meta.get("usage", {}),
            "commands": meta.get("commands", []),
            "messages": msgs,
            "running": session_id in self.active_turns,
            "autoApprove": self.session_auto_approve.get(session_id, False),
            "pendingPermissions": pending,
        }

    async def set_config(self, session_id: str, config_id: str, value: Any) -> dict[str, Any]:
        """Apply a session setting either locally (``auto_approve``) or via ACP RPC."""
        if config_id == "auto_approve":
            enabled = bool(value)
            self.session_auto_approve[session_id] = enabled
            # Flush any permissions already waiting on this session when turning auto-approve on
            if enabled:
                for perm_id, rec in list(self.pending_permissions.items()):
                    if rec["sessionId"] == session_id:
                        opts = rec.get("options") or []
                        chosen = next(
                            (
                                o["optionId"]
                                for o in opts
                                if o.get("kind") in ("allow_once", "allow_always")
                                or o.get("optionId") == "allow"
                            ),
                            opts[0]["optionId"] if opts else "allow",
                        )
                        await self.respond_permission(perm_id, chosen)
            return {
                "autoApprove": enabled,
                "configOptions": self.session_meta.get(session_id, {}).get("configOptions", []),
            }

        await self.ensure_connected()
        res = await self._send_request(
            "session/set_config_option",
            {"sessionId": session_id, "configId": config_id, "value": str(value)},
            timeout=15.0,
        )
        meta = self.session_meta.setdefault(session_id, {})
        if "configOptions" in res:
            meta["configOptions"] = res["configOptions"]
        return {
            "autoApprove": self.session_auto_approve.get(session_id, False),
            "configOptions": meta.get("configOptions", []),
        }

    async def start_prompt(
        self,
        session_id: str,
        text: str,
        images: list[dict[str, str]] | None = None,
    ) -> None:
        """Spawn a background task to execute a ``session/prompt`` turn."""
        await self.ensure_connected()
        if session_id in self.active_turns:
            raise RuntimeError("A turn is already running for this session")

        clean_images = [
            {
                "name": str(img.get("name") or "image"),
                "mimeType": str(img.get("mimeType") or "image/png"),
                "data": str(img.get("data") or ""),
            }
            for img in (images or [])
            if isinstance(img, dict) and img.get("data")
        ]

        user_msg: dict[str, Any] = {"role": "user", "content": text}
        if clean_images:
            user_msg["images"] = clean_images

        msgs = self.session_messages.setdefault(session_id, [])
        msgs.append(user_msg)
        self.live_turns[session_id] = {
            "role": "assistant",
            "content": "",
            "thinking": "",
            "toolCalls": [],
        }

        await self.broadcast({
            "type": "turn_start",
            "host": self.host_id,
            "sessionId": session_id,
            "userMessage": text,
            "images": clean_images,
        })

        task = asyncio.create_task(
            self._run_prompt(session_id, text, clean_images),
            name=f"acp-turn-{self.host_id}-{session_id[:8]}",
        )
        self.active_turns[session_id] = task

    async def _run_prompt(
        self,
        session_id: str,
        text: str,
        images: list[dict[str, str]] | None = None,
    ) -> None:
        """Execute ``session/prompt`` until completion and commit the accumulated reply."""
        result: dict[str, Any] = {}
        error: str | None = None
        prompt_blocks: list[dict[str, Any]] = []
        for img in (images or []):
            prompt_blocks.append({
                "type": "image",
                "data": img["data"],
                "mimeType": img["mimeType"],
            })
        prompt_text = text.strip() if text else ""
        if prompt_text or not prompt_blocks:
            prompt_blocks.append({"type": "text", "text": prompt_text or "Please inspect the attached image(s)."})
        elif prompt_blocks:
            prompt_blocks.append({"type": "text", "text": "Please inspect the attached image(s)."})

        try:
            result = await self._send_request(
                "session/prompt",
                {
                    "sessionId": session_id,
                    "prompt": prompt_blocks,
                },
                timeout=None,  # Agent turns can run indefinitely while awaiting tools/approvals
            )
        except Exception as exc:
            error = str(exc)
            log.error("[%s] prompt failed (%s): %s", self.host_id, session_id, exc)
        finally:
            live = self.live_turns.pop(session_id, None)
            if live and (live["content"] or live["thinking"] or live["toolCalls"]):
                self.session_messages.setdefault(session_id, []).append(live)
            self.active_turns.pop(session_id, None)
            await self.broadcast({
                "type": "turn_end",
                "host": self.host_id,
                "sessionId": session_id,
                "result": result,
                "error": error,
                "title": self.session_meta.get(session_id, {}).get("title"),
            })

    async def cancel_turn(self, session_id: str) -> None:
        """Cancel any waiting permissions for the session and send ``session/cancel``."""
        if not self.is_connected():
            return

        for perm_id, rec in list(self.pending_permissions.items()):
            if rec["sessionId"] == session_id:
                self.pending_permissions.pop(perm_id, None)
                try:
                    await self._write_json({
                        "jsonrpc": "2.0",
                        "id": rec["rpcId"],
                        "result": {"outcome": {"outcome": "cancelled"}},
                    })
                except Exception:
                    pass
                await self.broadcast({
                    "type": "permission_resolved",
                    "host": self.host_id,
                    "sessionId": session_id,
                    "permId": perm_id,
                    "optionId": "cancelled",
                })

        await self._send_notification("session/cancel", {"sessionId": session_id})

    async def respond_permission(self, perm_id: str, option_id: str) -> dict[str, Any]:
        """Resolve a parked permission prompt by replying to its original JSON-RPC ID."""
        rec = self.pending_permissions.pop(perm_id, None)
        if not rec:
            raise KeyError("Permission request not found or already resolved")

        if option_id == "cancelled":
            outcome: dict[str, Any] = {"outcome": "cancelled"}
        else:
            outcome = {"outcome": "selected", "optionId": option_id}

        await self._write_json({
            "jsonrpc": "2.0",
            "id": rec["rpcId"],
            "result": {"outcome": outcome},
        })
        await self.broadcast({
            "type": "permission_resolved",
            "host": self.host_id,
            "sessionId": rec["sessionId"],
            "permId": perm_id,
            "optionId": option_id,
        })
        return {"ok": True, "permId": perm_id, "optionId": option_id}
