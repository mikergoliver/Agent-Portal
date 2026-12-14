/**
 * AGY & Ollama Web Portal — Frontend Application
 *
 * Single-page vanilla JS client (no build step or external CDN dependencies).
 * Communicates with the FastAPI backend via:
 *   - REST endpoints (/api/health, /api/acp/*, /api/ollama/*) for CRUD and actions
 *   - WebSocket (/ws) for live token streaming, tool call updates, permission prompts,
 *     and host connectivity changes
 *
 * All ACP host targets and Ollama metadata are loaded dynamically from /api/health,
 * so adding/renaming hosts in config.json requires zero frontend code edits.
 */
(() => {
  'use strict';

  // ---------- Application State ----------
  const state = {
    portal: { title: 'AGY & Ollama Portal', subtitle: '' },
    target: localStorage.getItem('portal.target') || '',
    hostOrder: [],
    hosts: {},
    ollama: { enabled: true, id: 'ollama', label: 'Ollama Local', subtitle: 'Local LLMs', accent: '#34d399', online: false, models: [] },
    sessionsByTarget: {},
    activeSessionId: null, // Active ACP sessionId or Ollama threadId
    activeCwd: '~',
    activeTitle: 'New Session',
    configOptions: [],
    commands: [],
    usage: {},
    autoApprove: false,
    ollamaModel: localStorage.getItem('portal.ollamaModel') || '',
    ollamaSystemPrompt: '',
    messages: [],
    running: false,
    pendingPermissions: {}, // permId -> permission object across all hosts
    ws: null,
    wsReconnectTimer: null,
    wideMode: localStorage.getItem('portal.wideMode') === '1',
  };

  // ---------- DOM References ----------
  const $ = (id) => document.getElementById(id);
  const el = {
    sidebar: $('sidebar'),
    backdrop: $('sidebar-backdrop'),
    brandTitle: $('brand-title'),
    wsStatusText: $('ws-status-text'),
    targetList: $('target-list'),
    sessionList: $('session-list'),
    sessionSearch: $('session-search'),
    activeTargetPill: $('active-target-pill'),
    sessionTitle: $('session-title'),
    sessionSubtitle: $('session-subtitle'),
    controlsBar: $('controls-bar'),
    ctrlCwdWrap: $('ctrl-cwd-wrap'),
    ctrlModelWrap: $('ctrl-model-wrap'),
    ctrlThinkingWrap: $('ctrl-thinking-wrap'),
    ctrlModeWrap: $('ctrl-mode-wrap'),
    ctrlApproveWrap: $('ctrl-approve-wrap'),
    ctrlSyspromptWrap: $('ctrl-sysprompt-wrap'),
    selectCwd: $('select-cwd'),
    selectModel: $('select-model'),
    selectThinking: $('select-thinking'),
    selectMode: $('select-mode'),
    btnAutoApprove: $('btn-auto-approve'),
    autoApproveLabel: $('auto-approve-label'),
    btnSysprompt: $('btn-sysprompt'),
    usageMeter: $('usage-meter'),
    messagesContainer: $('messages-container'),
    messagesInner: $('messages-inner'),
    permissionsDock: $('permissions-dock'),
    btnPendingAlert: $('btn-pending-alert'),
    promptInput: $('prompt-input'),
    btnSend: $('btn-send'),
    btnCancel: $('btn-cancel'),
    btnSlash: $('btn-slash'),
    slashMenu: $('slash-menu'),
    btnNewChat: $('btn-new-chat'),
    btnRefreshSessions: $('btn-refresh-sessions'),
    btnReconnectHost: $('btn-reconnect-host'),
    btnWideToggle: $('btn-wide-toggle'),
    btnOpenSidebar: $('btn-open-sidebar'),
    btnCloseSidebar: $('btn-close-sidebar'),
    btnControlsToggle: $('btn-controls-toggle'),
    modalSysprompt: $('modal-sysprompt'),
    syspromptInput: $('sysprompt-input'),
    btnSyspromptCancel: $('btn-sysprompt-cancel'),
    btnSyspromptSave: $('btn-sysprompt-save'),
    toastContainer: $('toast-container'),
  };

  // ---------- Viewport & Networking Helpers ----------

  function isMobileViewport() {
    return window.matchMedia('(max-width: 899px)').matches;
  }

  function isCoarsePointer() {
    return window.matchMedia('(pointer: coarse)').matches && isMobileViewport();
  }

  /** Display a transient toast banner in the bottom-right corner. */
  function toast(msg, isError = false) {
    const div = document.createElement('div');
    div.className = 'toast' + (isError ? ' error' : '');
    div.textContent = msg;
    el.toastContainer.appendChild(div);
    setTimeout(() => div.remove(), isError ? 5000 : 2800);
  }

  /** Thin JSON fetch wrapper that surfaces FastAPI's `detail` message on error. */
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const body = await res.json();
        if (body.detail) detail = body.detail;
      } catch (_) {}
      throw new Error(detail);
    }
    return res.json();
  }

  /** Convert a #rrggbb hex color into an rgba() translucent tint for active pills/buttons. */
  function hexToRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return `rgba(56, 189, 248, ${alpha})`;
    const num = parseInt(m[1], 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  /** Apply the active target's configured accent color to CSS custom properties. */
  function applyTargetAccent(targetId) {
    const accent = targetId === 'ollama'
      ? (state.ollama.accent || '#34d399')
      : (state.hosts[targetId]?.accent || '#38bdf8');
    document.documentElement.style.setProperty('--accent', accent);
    document.documentElement.style.setProperty('--accent-soft', hexToRgba(accent, 0.15));
  }

  /** Return the ordered list of configured ACP host IDs. */
  function getOrderedHostIds() {
    if (state.hostOrder.length) {
      return state.hostOrder.filter((id) => Boolean(state.hosts[id]));
    }
    return Object.keys(state.hosts);
  }

  /** Return all valid selectable target IDs (configured ACP hosts + Ollama if enabled). */
  function getAllTargetIds() {
    const ids = [...getOrderedHostIds()];
    if (state.ollama.enabled !== false) {
      ids.push('ollama');
    }
    return ids;
  }

  // ---------- Safe Markdown Renderer ----------
  // Escapes all raw HTML before applying a curated set of Markdown transformations,
  // avoiding third-party parser dependencies while preventing XSS from model output.

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderInline(text) {
    let out = escapeHtml(text);
    // Extract inline code spans first so formatting rules don't touch code contents
    const codeTokens = [];
    out = out.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code class="inline-code">${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });
    // Links [text](https://...)
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    // Bold **text**
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    // Italic *text*
    out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
    // Restore inline code spans
    out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeTokens[Number(i)]);
    return out;
  }

  function renderMarkdown(raw) {
    if (!raw) return '';
    const src = String(raw).replace(/\r\n/g, '\n');

    // Split out fenced code blocks (```lang ... ```) before parsing prose blocks
    const blocks = [];
    const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    let lastIdx = 0;
    let match;
    while ((match = fenceRe.exec(src)) !== null) {
      if (match.index > lastIdx) {
        blocks.push({ type: 'text', value: src.slice(lastIdx, match.index) });
      }
      blocks.push({ type: 'code', lang: match[1] || 'text', value: match[2] });
      lastIdx = fenceRe.lastIndex;
    }
    if (lastIdx < src.length) {
      blocks.push({ type: 'text', value: src.slice(lastIdx) });
    }

    return blocks.map((blk) => {
      if (blk.type === 'code') {
        const encoded = encodeURIComponent(blk.value);
        return `<div class="code-block">
          <div class="code-header">
            <span>${escapeHtml(blk.lang)}</span>
            <button class="code-copy-btn" data-copy="${encoded}" type="button">Copy</button>
          </div>
          <pre><code>${escapeHtml(blk.value)}</code></pre>
        </div>`;
      }
      return renderTextBlock(blk.value);
    }).join('');
  }

  function renderTextBlock(text) {
    const lines = text.split('\n');
    let html = '';
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        html += '<hr>';
        i++;
        continue;
      }

      // Headings (# through ####)
      const hMatch = line.match(/^(#{1,4})\s+(.*)$/);
      if (hMatch) {
        const lvl = hMatch[1].length;
        html += `<h${lvl}>${renderInline(hMatch[2])}</h${lvl}>`;
        i++;
        continue;
      }

      // GitHub-flavored pipe tables
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const parseRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        html += '<table><thead><tr>' +
          headers.map((h) => `<th>${renderInline(h)}</th>`).join('') +
          '</tr></thead><tbody>' +
          rows.map((r) => '<tr>' + r.map((c) => `<td>${renderInline(c)}</td>`).join('') + '</tr>').join('') +
          '</tbody></table>';
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        html += `<blockquote>${qLines.map(renderInline).join('<br>')}</blockquote>`;
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
          i++;
        }
        html += '<ul>' + items.map((it) => `<li>${renderInline(it)}</li>`).join('') + '</ul>';
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i++;
        }
        html += '<ol>' + items.map((it) => `<li>${renderInline(it)}</li>`).join('') + '</ol>';
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) &&
        !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
      ) {
        pLines.push(lines[i]);
        i++;
      }
      html += `<p>${pLines.map(renderInline).join('<br>')}</p>`;
    }
    return html;
  }

  // ---------- UI Rendering ----------

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /** Render the sidebar target switcher buttons from the backend's configured hosts + Ollama. */
  function renderTargetList() {
    el.targetList.innerHTML = '';

    for (const hid of getOrderedHostIds()) {
      const h = state.hosts[hid];
      const btn = document.createElement('button');
      btn.className = 'target-card' + (state.target === hid ? ' active' : '');
      btn.dataset.target = hid;
      btn.setAttribute('role', 'tab');

      const dot = document.createElement('span');
      dot.className = 'status-dot';
      dot.id = `dot-${hid}`;

      const meta = document.createElement('span');
      meta.className = 'target-meta';

      const name = document.createElement('span');
      name.className = 'target-name';
      name.textContent = h.label || hid;

      const desc = document.createElement('span');
      desc.className = 'target-desc';
      desc.textContent = h.subtitle || 'Antigravity ACP';

      meta.append(name, desc);

      const badge = document.createElement('span');
      badge.className = 'perm-badge hidden';
      badge.id = `badge-${hid}`;
      badge.textContent = '0';

      btn.append(dot, meta, badge);
      btn.addEventListener('click', () => switchTarget(hid));
      el.targetList.appendChild(btn);
    }

    if (state.ollama.enabled !== false) {
      const btn = document.createElement('button');
      btn.className = 'target-card' + (state.target === 'ollama' ? ' active' : '');
      btn.dataset.target = 'ollama';
      btn.setAttribute('role', 'tab');

      const dot = document.createElement('span');
      dot.className = 'status-dot';
      dot.id = 'dot-ollama';

      const meta = document.createElement('span');
      meta.className = 'target-meta';

      const name = document.createElement('span');
      name.className = 'target-name';
      name.textContent = state.ollama.label || 'Ollama Local';

      const desc = document.createElement('span');
      desc.className = 'target-desc';
      desc.id = 'ollama-count-desc';
      desc.textContent = state.ollama.subtitle || 'Local LLMs';

      meta.append(name, desc);
      btn.append(dot, meta);
      btn.addEventListener('click', () => switchTarget('ollama'));
      el.targetList.appendChild(btn);
    }

    updateHostBadges();
  }

  /** Sync online/offline indicator dots and pending-permission badges for all targets. */
  function updateHostBadges() {
    for (const hid of getOrderedHostIds()) {
      const h = state.hosts[hid];
      const dot = $(`dot-${hid}`);
      const badge = $(`badge-${hid}`);
      if (dot) {
        dot.className = 'status-dot ' + (h?.connected ? 'online' : (h?.lastError ? 'error' : ''));
      }
      const pCount = Object.values(state.pendingPermissions).filter((p) => p.host === hid).length;
      if (badge) {
        badge.textContent = String(pCount);
        badge.classList.toggle('hidden', pCount === 0);
      }
    }

    const oDot = $('dot-ollama');
    if (oDot) {
      oDot.className = 'status-dot ' + (state.ollama.online ? 'online' : 'error');
    }
    const oDesc = $('ollama-count-desc');
    if (oDesc) {
      const baseSub = state.ollama.subtitle || 'Local LLMs';
      oDesc.textContent = state.ollama.online
        ? `${state.ollama.models.length} model${state.ollama.models.length === 1 ? '' : 's'} · ${baseSub}`
        : `Offline · ${baseSub}`;
    }

    const totalPending = Object.keys(state.pendingPermissions).length;
    el.btnPendingAlert.classList.toggle('hidden', totalPending === 0);
    if (totalPending > 0) {
      el.btnPendingAlert.textContent = `⚠ ${totalPending} Approval${totalPending > 1 ? 's' : ''}`;
    }
  }

  /** Render the filtered conversation list in the sidebar for the active target. */
  function renderSessionList() {
    const query = (el.sessionSearch.value || '').trim().toLowerCase();
    const list = state.sessionsByTarget[state.target] || [];
    const filtered = list.filter((s) => {
      const title = (s.title || s.sessionId || s.id || '').toLowerCase();
      const sub = (s.cwd || s.model || '').toLowerCase();
      return !query || title.includes(query) || sub.includes(query);
    });

    if (!filtered.length) {
      el.sessionList.innerHTML = `<div class="empty-sessions">${
        query ? 'No matching conversations' : 'No saved conversations yet. Start a new chat!'
      }</div>`;
      return;
    }

    el.sessionList.innerHTML = '';
    const defaultCwd = state.hosts[state.target]?.defaultCwd || '~';

    for (const item of filtered) {
      const id = state.target === 'ollama' ? item.id : item.sessionId;
      const row = document.createElement('div');
      row.className = 'session-item' + (id === state.activeSessionId ? ' active' : '');

      const textWrap = document.createElement('div');
      textWrap.className = 'session-item-text';
      const titleDiv = document.createElement('div');
      titleDiv.className = 'session-item-title';
      titleDiv.textContent = item.title || 'Untitled';
      const metaDiv = document.createElement('div');
      metaDiv.className = 'session-item-meta';
      const sub = state.target === 'ollama'
        ? `${item.model} · ${formatRelativeTime(item.updatedAt)}`
        : `${item.cwd || defaultCwd} · ${formatRelativeTime(item.updatedAt)}`;
      metaDiv.textContent = sub;
      textWrap.append(titleDiv, metaDiv);
      row.appendChild(textWrap);

      row.addEventListener('click', () => openSession(id, item.cwd));

      // Ollama threads are stored locally in SQLite and can be deleted from the UI
      if (state.target === 'ollama') {
        const del = document.createElement('button');
        del.className = 'session-del-btn';
        del.title = 'Delete thread';
        del.textContent = '✕';
        del.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          if (!confirm(`Delete "${item.title}"?`)) return;
          await deleteOllamaThread(id);
        });
        row.appendChild(del);
      }

      el.sessionList.appendChild(row);
    }
  }

  /** Synchronize the topbar, session dropdowns, and composer state for the active target. */
  function renderControls() {
    const isOllama = state.target === 'ollama';
    const hostInfo = state.hosts[state.target];
    document.body.dataset.target = state.target;
    applyTargetAccent(state.target);

    document.querySelectorAll('.target-card').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.target === state.target);
    });

    el.activeTargetPill.textContent = isOllama
      ? (state.ollama.label || 'Ollama')
      : (hostInfo?.label || state.target || 'Portal');
    el.sessionTitle.textContent = state.activeTitle || (isOllama ? 'Ollama Chat' : 'New Session');
    el.sessionSubtitle.textContent = isOllama
      ? (state.ollamaModel || 'Select model')
      : state.activeCwd;

    // Show/hide controls specific to ACP vs Ollama
    el.ctrlCwdWrap.classList.toggle('hidden', isOllama);
    el.ctrlThinkingWrap.classList.toggle('hidden', isOllama);
    el.ctrlModeWrap.classList.toggle('hidden', isOllama);
    el.ctrlApproveWrap.classList.toggle('hidden', isOllama);
    el.ctrlSyspromptWrap.classList.toggle('hidden', !isOllama);
    el.btnSlash.classList.toggle('hidden', isOllama);
    el.btnReconnectHost.classList.toggle('hidden', isOllama);

    if (isOllama) {
      el.ctrlModelWrap.classList.remove('hidden');
      el.selectModel.innerHTML = '';
      if (!state.ollama.models.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No models found';
        el.selectModel.appendChild(opt);
      } else {
        for (const m of state.ollama.models) {
          const opt = document.createElement('option');
          opt.value = m.name;
          opt.textContent = `${m.name} (${m.sizeGb} GB)`;
          if (m.name === state.ollamaModel) opt.selected = true;
          el.selectModel.appendChild(opt);
        }
      }
      el.usageMeter.classList.add('hidden');
      el.promptInput.placeholder = `Chat with ${state.ollamaModel || 'Ollama'}…`;
    } else {
      const cwds = hostInfo?.quickCwds?.length ? hostInfo.quickCwds : [state.activeCwd || '~'];
      const uniqueCwds = Array.from(new Set([state.activeCwd, ...cwds].filter(Boolean)));
      el.selectCwd.innerHTML = '';
      for (const c of uniqueCwds) {
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        if (c === state.activeCwd) opt.selected = true;
        el.selectCwd.appendChild(opt);
      }

      const populateCfg = (selectEl, cfgId, wrapEl) => {
        const optCfg = (state.configOptions || []).find((c) => c.id === cfgId);
        if (!optCfg || !optCfg.options?.length) {
          wrapEl.classList.add('hidden');
          return;
        }
        wrapEl.classList.remove('hidden');
        selectEl.innerHTML = '';
        for (const o of optCfg.options) {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.name;
          if (o.value === optCfg.currentValue) opt.selected = true;
          selectEl.appendChild(opt);
        }
      };

      populateCfg(el.selectModel, 'model', el.ctrlModelWrap);
      populateCfg(el.selectThinking, 'thought_level', el.ctrlThinkingWrap);
      populateCfg(el.selectMode, 'mode', el.ctrlModeWrap);

      el.btnAutoApprove.classList.toggle('active', state.autoApprove);
      el.btnAutoApprove.setAttribute('aria-pressed', String(state.autoApprove));
      el.autoApproveLabel.textContent = state.autoApprove ? 'Auto-approve' : 'Ask';

      if (state.usage?.size) {
        const pct = Math.round((state.usage.used / state.usage.size) * 100);
        el.usageMeter.textContent = `ctx ${pct}%`;
        el.usageMeter.classList.remove('hidden');
      } else {
        el.usageMeter.classList.add('hidden');
      }
      el.promptInput.placeholder = `Message agy on ${hostInfo?.label || state.target}… (type / for commands)`;
    }

    el.btnCancel.classList.toggle('hidden', !state.running);
    el.btnSend.disabled = state.running;
  }

  /** Build a collapsible <details> card displaying an ACP tool invocation and its output. */
  function renderToolCard(tc) {
    const details = document.createElement('details');
    details.className = 'tool-card';
    if (tc.status === 'in_progress' || tc.status === 'pending') {
      details.open = false;
    }

    const summary = document.createElement('summary');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'tool-name';
    nameSpan.textContent = tc.name || 'tool';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'tool-title';
    titleSpan.textContent = tc.title || '';

    const statusSpan = document.createElement('span');
    statusSpan.className = `tool-status ${tc.status || 'in_progress'}`;
    statusSpan.textContent = tc.status || 'running';

    summary.append(nameSpan, titleSpan, statusSpan);
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'tool-body';

    if (tc.args && Object.keys(tc.args).length) {
      const pre = document.createElement('pre');
      pre.className = 'tool-pre';
      pre.textContent = tc.args.CommandLine
        ? `$ ${tc.args.CommandLine}`
        : JSON.stringify(tc.args, null, 2);
      body.appendChild(pre);
    }

    if (tc.output) {
      const pre = document.createElement('pre');
      pre.className = 'tool-pre';
      pre.textContent = tc.output.length > 8000 ? tc.output.slice(0, 8000) + '\n… (truncated)' : tc.output;
      body.appendChild(pre);
    }

    details.appendChild(body);
    return details;
  }

  /** Render the chat message stream (or a welcome card with quick prompts when empty). */
  function renderMessages(scrollBottom = true) {
    const container = el.messagesInner;
    container.innerHTML = '';

    if (!state.messages.length) {
      const card = document.createElement('div');
      card.className = 'welcome-card';
      if (state.target === 'ollama') {
        const label = escapeHtml(state.ollama.label || 'Ollama Local');
        card.innerHTML = `
          <h2>${label} Chat</h2>
          <p>Connected directly to your configured Ollama endpoint. Pick a model above and start chatting — conversation threads are persisted locally in SQLite.</p>
          <div class="quick-prompts">
            <button class="quick-chip" data-prompt="Write a concise bash one-liner to find the 10 largest directories under /var." type="button">Bash disk one-liner</button>
            <button class="quick-chip" data-prompt="Explain the key differences between systemd user services and system services on Linux." type="button">systemd user vs system</button>
          </div>`;
      } else {
        const hostLabel = escapeHtml(state.hosts[state.target]?.label || state.target);
        card.innerHTML = `
          <h2>Antigravity Agent on <code>${hostLabel}</code></h2>
          <p>Live <code>agy acp</code> session. Commands outside your allowlist will appear as an interactive Approve / Deny card below.</p>
          <div class="quick-prompts">
            <button class="quick-chip" data-prompt="Check system uptime, memory usage, and disk space on this host." type="button">System health check</button>
            <button class="quick-chip" data-prompt="List running Docker containers and highlight any with recent errors." type="button">Check Docker containers</button>
            <button class="quick-chip" data-prompt="Summarize the directory layout and git status of the current workspace." type="button">Workspace overview</button>
          </div>`;
      }
      card.querySelectorAll('.quick-chip').forEach((btn) => {
        btn.addEventListener('click', () => {
          el.promptInput.value = btn.dataset.prompt;
          sendCurrentPrompt();
        });
      });
      container.appendChild(card);
      return;
    }

    state.messages.forEach((msg, idx) => {
      const row = document.createElement('div');
      row.className = `msg-row ${msg.role}`;

      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';

      if (msg.role === 'user') {
        bubble.textContent = msg.content || '';
      } else {
        if (msg.thinking) {
          const det = document.createElement('details');
          det.className = 'thinking-box';
          const isStreamingThis = state.running && idx === state.messages.length - 1 && !msg.content;
          if (isStreamingThis) det.open = true;
          const sum = document.createElement('summary');
          sum.textContent = isStreamingThis ? 'Thinking…' : 'Thought process';
          const body = document.createElement('div');
          body.className = 'thinking-content';
          body.textContent = msg.thinking;
          det.append(sum, body);
          bubble.appendChild(det);
        }

        if (msg.toolCalls && msg.toolCalls.length) {
          const tlist = document.createElement('div');
          tlist.className = 'tool-list';
          for (const tc of msg.toolCalls) {
            tlist.appendChild(renderToolCard(tc));
          }
          bubble.appendChild(tlist);
        }

        if (msg.content) {
          const md = document.createElement('div');
          md.className = 'md-body';
          md.innerHTML = renderMarkdown(msg.content);
          bubble.appendChild(md);
        }

        if (state.running && idx === state.messages.length - 1) {
          const typing = document.createElement('div');
          typing.className = 'typing-indicator';
          typing.innerHTML = '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span><span>Working…</span>';
          bubble.appendChild(typing);
        }

        if (msg.meta && (msg.meta.tokPerSec || msg.meta.model)) {
          const meta = document.createElement('div');
          meta.className = 'msg-meta';
          const parts = [];
          if (msg.meta.model) parts.push(msg.meta.model);
          if (msg.meta.tokens) parts.push(`${msg.meta.tokens} tok`);
          if (msg.meta.tokPerSec) parts.push(`${msg.meta.tokPerSec} tok/s`);
          if (msg.meta.cancelled) parts.push('stopped');
          meta.textContent = parts.join(' · ');
          bubble.appendChild(meta);
        }
      }

      row.appendChild(bubble);
      container.appendChild(row);
    });

    if (scrollBottom) {
      el.messagesContainer.scrollTop = el.messagesContainer.scrollHeight;
    }
  }

  /** Render interactive Allow/Deny cards for any waiting ACP permission prompts across all hosts. */
  function renderPermissionsDock() {
    const allPerms = Object.values(state.pendingPermissions);
    if (!allPerms.length) {
      el.permissionsDock.classList.add('hidden');
      el.permissionsDock.innerHTML = '';
      updateHostBadges();
      return;
    }

    el.permissionsDock.classList.remove('hidden');
    el.permissionsDock.innerHTML = '';

    for (const perm of allPerms) {
      const card = document.createElement('div');
      card.className = 'perm-card';

      const tc = perm.toolCall || {};
      const cmdText = tc.args?.CommandLine
        ? `$ ${tc.args.CommandLine}`
        : (tc.title || tc.name || JSON.stringify(tc.args || {}, null, 2));

      const header = document.createElement('div');
      header.className = 'perm-header';
      header.innerHTML = `
        <span class="perm-title">Permission requested: ${escapeHtml(tc.name || 'tool')}</span>
        <span class="perm-host-tag">${escapeHtml(state.hosts[perm.host]?.label || perm.host)}</span>
      `;

      const pre = document.createElement('pre');
      pre.className = 'perm-cmd';
      pre.textContent = cmdText;

      const actions = document.createElement('div');
      actions.className = 'perm-actions';

      const options = perm.options?.length ? perm.options : [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ];

      for (const opt of options) {
        const btn = document.createElement('button');
        const isDeny = opt.kind?.startsWith('reject') || opt.optionId === 'deny';
        btn.className = isDeny ? 'btn-danger' : 'btn-primary';
        btn.textContent = opt.name || opt.optionId;
        btn.addEventListener('click', () => respondPermission(perm.host, perm.permId, opt.optionId));
        actions.appendChild(btn);
      }

      card.append(header, pre, actions);
      el.permissionsDock.appendChild(card);
    }

    updateHostBadges();
  }

  // ---------- Backend Actions ----------

  /** Fetch portal metadata, host statuses, Ollama models, and any pending permissions. */
  async function fetchHealth() {
    try {
      const data = await api('/api/health');
      if (data.portal?.title) {
        state.portal = data.portal;
        el.brandTitle.textContent = data.portal.title;
        document.title = data.portal.subtitle
          ? `${data.portal.title} — ${data.portal.subtitle}`
          : data.portal.title;
      }

      state.hosts = data.hosts || {};
      state.hostOrder = Array.isArray(data.hostOrder) ? data.hostOrder : Object.keys(state.hosts);
      state.ollama = { ...state.ollama, ...(data.ollama || {}) };

      // Ensure session bucket exists for every configured target
      for (const tid of getAllTargetIds()) {
        if (!state.sessionsByTarget[tid]) state.sessionsByTarget[tid] = [];
      }

      if (!state.ollamaModel && state.ollama.models?.length) {
        state.ollamaModel = state.ollama.models[0].name;
      }

      // Sync pending permissions across all hosts
      state.pendingPermissions = {};
      for (const h of Object.values(state.hosts)) {
        for (const p of (h.pendingPermissions || [])) {
          state.pendingPermissions[p.permId] = p;
        }
      }

      renderTargetList();
      renderPermissionsDock();
    } catch (err) {
      toast(`Health check failed: ${err.message}`, true);
    }
  }

  /** Reload the sidebar session/thread list for the currently active target. */
  async function refreshSessions() {
    el.sessionList.innerHTML = '<div class="empty-sessions">Loading…</div>';
    try {
      if (state.target === 'ollama') {
        const res = await api('/api/ollama/threads');
        state.sessionsByTarget.ollama = res.threads || [];
      } else {
        const res = await api(`/api/acp/${state.target}/sessions?cwd=${encodeURIComponent(state.activeCwd)}`);
        state.sessionsByTarget[state.target] = res.sessions || [];
      }
      renderSessionList();
    } catch (err) {
      el.sessionList.innerHTML = `<div class="empty-sessions">${escapeHtml(err.message)}</div>`;
    }
  }

  /** Switch between configured ACP hosts and the local Ollama chat backend. */
  async function switchTarget(target) {
    const validTargets = getAllTargetIds();
    if (!validTargets.length) {
      toast('No targets configured in config.json', true);
      return;
    }
    const nextTarget = validTargets.includes(target) ? target : validTargets[0];

    state.target = nextTarget;
    localStorage.setItem('portal.target', nextTarget);
    state.activeSessionId = null;
    state.messages = [];
    state.running = false;
    state.configOptions = [];
    state.usage = {};
    state.commands = [];
    state.autoApprove = false;

    if (nextTarget !== 'ollama') {
      state.activeCwd = state.hosts[nextTarget]?.defaultCwd || '~';
      state.activeTitle = 'New Session';
    } else {
      state.activeTitle = 'New Ollama Chat';
      state.ollamaSystemPrompt = '';
    }

    renderControls();
    renderMessages();
    await refreshSessions();

    if (nextTarget !== 'ollama') {
      // Auto-create a ready ACP session so model/thinking/mode selectors populate immediately
      await createNewChat(false);
    } else if (state.sessionsByTarget.ollama?.length) {
      await openSession(state.sessionsByTarget.ollama[0].id);
    }
  }

  /** Create a new ACP session or SQLite Ollama thread for the current target. */
  async function createNewChat(closeDrawer = true) {
    if (closeDrawer) closeMobileSidebar();
    try {
      if (state.target === 'ollama') {
        const model = state.ollamaModel || state.ollama.models[0]?.name;
        if (!model) {
          toast('No Ollama models available — check your Ollama server', true);
          return;
        }
        const t = await api('/api/ollama/threads', {
          method: 'POST',
          body: JSON.stringify({ model, title: 'New Ollama Chat' }),
        });
        state.activeSessionId = t.id;
        state.activeTitle = t.title;
        state.ollamaModel = t.model;
        state.ollamaSystemPrompt = t.systemPrompt || '';
        state.messages = [];
        state.running = false;
        await refreshSessions();
      } else {
        const snap = await api(`/api/acp/${state.target}/sessions`, {
          method: 'POST',
          body: JSON.stringify({ cwd: state.activeCwd }),
        });
        applyAcpSnapshot(snap);
        await refreshSessions();
      }
      renderControls();
      renderMessages();
      el.promptInput.focus();
    } catch (err) {
      toast(`Could not create chat: ${err.message}`, true);
    }
  }

  /** Hydrate local UI state from a backend ACP session snapshot. */
  function applyAcpSnapshot(snap) {
    state.activeSessionId = snap.sessionId;
    state.activeCwd = snap.cwd || state.activeCwd;
    state.activeTitle = snap.title || 'Session';
    state.configOptions = snap.configOptions || [];
    state.usage = snap.usage || {};
    state.commands = snap.commands || [];
    state.autoApprove = Boolean(snap.autoApprove);
    state.messages = snap.messages || [];
    state.running = Boolean(snap.running);
    for (const p of (snap.pendingPermissions || [])) {
      state.pendingPermissions[p.permId] = p;
    }
    renderPermissionsDock();
  }

  /** Load an existing ACP session or Ollama thread from the backend. */
  async function openSession(id, cwd) {
    closeMobileSidebar();
    try {
      if (state.target === 'ollama') {
        const t = await api(`/api/ollama/threads/${id}`);
        state.activeSessionId = t.id;
        state.activeTitle = t.title;
        state.ollamaModel = t.model;
        state.ollamaSystemPrompt = t.systemPrompt || '';
        state.messages = t.messages || [];
        state.running = Boolean(t.running);
      } else {
        const snap = await api(`/api/acp/${state.target}/sessions/${id}/load`, {
          method: 'POST',
          body: JSON.stringify({ cwd: cwd || state.activeCwd }),
        });
        applyAcpSnapshot(snap);
      }
      renderSessionList();
      renderControls();
      renderMessages();
    } catch (err) {
      toast(`Failed to open session: ${err.message}`, true);
    }
  }

  async function deleteOllamaThread(id) {
    try {
      await api(`/api/ollama/threads/${id}`, { method: 'DELETE' });
      if (state.activeSessionId === id) {
        state.activeSessionId = null;
        state.messages = [];
        state.activeTitle = 'New Ollama Chat';
      }
      await refreshSessions();
      renderControls();
      renderMessages();
    } catch (err) {
      toast(`Delete failed: ${err.message}`, true);
    }
  }

  /** Submit the composer text to the active ACP session or Ollama thread. */
  async function sendCurrentPrompt() {
    const text = el.promptInput.value.trim();
    if (!text || state.running) return;

    el.promptInput.value = '';
    autoSizeTextarea();
    el.slashMenu.classList.add('hidden');

    try {
      if (state.target === 'ollama') {
        if (!state.activeSessionId) {
          await createNewChat(false);
        }
        if (!state.activeSessionId) return;
        await api(`/api/ollama/threads/${state.activeSessionId}/chat`, {
          method: 'POST',
          body: JSON.stringify({ text, model: state.ollamaModel }),
        });
      } else {
        if (!state.activeSessionId) {
          await createNewChat(false);
        }
        if (!state.activeSessionId) return;
        await api(`/api/acp/${state.target}/sessions/${state.activeSessionId}/prompt`, {
          method: 'POST',
          body: JSON.stringify({ text }),
        });
      }
    } catch (err) {
      toast(`Send failed: ${err.message}`, true);
      el.promptInput.value = text;
      autoSizeTextarea();
    }
  }

  async function cancelCurrentTurn() {
    if (!state.activeSessionId) return;
    try {
      if (state.target === 'ollama') {
        await api(`/api/ollama/threads/${state.activeSessionId}/cancel`, { method: 'POST' });
      } else {
        await api(`/api/acp/${state.target}/sessions/${state.activeSessionId}/cancel`, { method: 'POST' });
      }
    } catch (err) {
      toast(`Cancel failed: ${err.message}`, true);
    }
  }

  async function respondPermission(host, permId, optionId) {
    try {
      await api(`/api/acp/${host}/permissions/${permId}`, {
        method: 'POST',
        body: JSON.stringify({ optionId }),
      });
      delete state.pendingPermissions[permId];
      renderPermissionsDock();
    } catch (err) {
      toast(`Permission response failed: ${err.message}`, true);
    }
  }

  async function setAcpConfig(configId, value) {
    if (!state.activeSessionId || state.target === 'ollama') return;
    try {
      const res = await api(`/api/acp/${state.target}/sessions/${state.activeSessionId}/config`, {
        method: 'POST',
        body: JSON.stringify({ configId, value }),
      });
      if (res.configOptions) state.configOptions = res.configOptions;
      if (typeof res.autoApprove === 'boolean') state.autoApprove = res.autoApprove;
      renderControls();
    } catch (err) {
      toast(`Setting update failed: ${err.message}`, true);
    }
  }

  // ---------- WebSocket Real-Time Event Stream ----------

  function ensureLiveAssistantMsg() {
    const last = state.messages[state.messages.length - 1];
    if (!last || last.role !== 'assistant') {
      state.messages.push({ role: 'assistant', content: '', thinking: '', toolCalls: [] });
    }
    return state.messages[state.messages.length - 1];
  }

  /** Dispatch incoming backend WebSocket broadcasts into UI state and re-render. */
  function handleWsEvent(ev) {
    if (ev.type === 'hello') {
      if (ev.hosts) state.hosts = ev.hosts;
      if (Array.isArray(ev.hostOrder)) state.hostOrder = ev.hostOrder;
      state.pendingPermissions = {};
      for (const h of Object.values(state.hosts)) {
        for (const p of (h.pendingPermissions || [])) {
          state.pendingPermissions[p.permId] = p;
        }
      }
      renderTargetList();
      renderPermissionsDock();
      return;
    }

    if (ev.type === 'host_status') {
      state.hosts[ev.host] = ev.status;
      updateHostBadges();
      return;
    }

    if (ev.type === 'permission_request') {
      const p = ev.permission;
      state.pendingPermissions[p.permId] = p;
      renderPermissionsDock();
      const hostLabel = state.hosts[ev.host]?.label || ev.host;
      toast(`Approval needed on ${hostLabel}: ${p.toolCall?.name || 'tool'}`);
      return;
    }

    if (ev.type === 'permission_resolved') {
      delete state.pendingPermissions[ev.permId];
      renderPermissionsDock();
      return;
    }

    // ACP streaming events for the currently viewed session
    if (ev.host === state.target && ev.sessionId === state.activeSessionId) {
      if (ev.type === 'turn_start') {
        state.running = true;
        state.messages.push({ role: 'user', content: ev.userMessage || '' });
        state.messages.push({ role: 'assistant', content: '', thinking: '', toolCalls: [] });
        renderControls();
        renderMessages();
        return;
      }

      if (ev.type === 'acp_update') {
        const upd = ev.update || {};
        const utype = upd.sessionUpdate;
        if (utype === 'session_info_update' && upd.title) {
          state.activeTitle = upd.title;
          el.sessionTitle.textContent = upd.title;
          refreshSessions();
        } else if (utype === 'usage_update') {
          state.usage = { used: upd.used || 0, size: upd.size || 0 };
          renderControls();
        } else if (utype === 'available_commands_update') {
          state.commands = upd.availableCommands || [];
        } else if (utype === 'agent_thought_chunk') {
          const text = upd.content?.text || '';
          if (text) {
            ensureLiveAssistantMsg().thinking += text;
            renderMessages();
          }
        } else if (utype === 'agent_message_chunk') {
          const text = upd.content?.text || '';
          if (text) {
            ensureLiveAssistantMsg().content += text;
            renderMessages();
          }
        } else if (utype === 'tool_call' || utype === 'tool_call_update') {
          const tc = upd.toolCall;
          if (tc) {
            const msg = ensureLiveAssistantMsg();
            const idx = msg.toolCalls.findIndex((x) => tc.toolCallId && x.toolCallId === tc.toolCallId);
            if (idx >= 0) msg.toolCalls[idx] = tc;
            else msg.toolCalls.push(tc);
            renderMessages();
          }
        }
        return;
      }

      if (ev.type === 'turn_end') {
        state.running = false;
        if (ev.title) state.activeTitle = ev.title;
        if (ev.error) {
          toast(`Turn error: ${ev.error}`, true);
          ensureLiveAssistantMsg().content += `\n\n> **Error:** ${ev.error}`;
        }
        renderControls();
        renderMessages();
        refreshSessions();
        return;
      }
    }

    // Ollama streaming events for the currently viewed thread
    if (state.target === 'ollama' && ev.threadId === state.activeSessionId) {
      if (ev.type === 'ollama_start') {
        state.running = true;
        state.messages.push({ role: 'user', content: ev.userMessage || '' });
        state.messages.push({ role: 'assistant', content: '', thinking: '', meta: { model: ev.model } });
        renderControls();
        renderMessages();
        return;
      }

      if (ev.type === 'ollama_chunk') {
        const msg = ensureLiveAssistantMsg();
        if (ev.thinking) msg.thinking += ev.thinking;
        if (ev.content) msg.content += ev.content;
        renderMessages();
        return;
      }

      if (ev.type === 'ollama_done') {
        state.running = false;
        if (ev.title) state.activeTitle = ev.title;
        const msg = ensureLiveAssistantMsg();
        if (ev.meta) msg.meta = ev.meta;
        if (ev.error) {
          toast(`Ollama error: ${ev.error}`, true);
          msg.content += `\n\n> **Error:** ${ev.error}`;
        }
        renderControls();
        renderMessages();
        refreshSessions();
      }
    }
  }

  /** Maintain a persistent WebSocket connection with auto-reconnect and state resync. */
  function connectWs() {
    if (state.ws && state.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;
    el.wsStatusText.textContent = 'Connecting…';

    ws.onopen = () => {
      el.wsStatusText.textContent = 'Connected · Live';
      // Resync active session on reconnect in case the mobile device slept mid-turn
      if (state.activeSessionId) {
        openSession(state.activeSessionId, state.activeCwd);
      }
    };

    ws.onmessage = (msg) => {
      if (msg.data === 'pong') return;
      try {
        handleWsEvent(JSON.parse(msg.data));
      } catch (err) {
        console.error('WS parse error', err);
      }
    };

    ws.onclose = () => {
      el.wsStatusText.textContent = 'Reconnecting…';
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = setTimeout(connectWs, 2000);
    };

    ws.onerror = () => ws.close();
  }

  // Application-level keepalive ping (prevents idle reverse proxies from dropping WS)
  setInterval(() => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send('ping');
    }
  }, 25000);

  // ---------- Composer & Navigation Helpers ----------

  function autoSizeTextarea() {
    el.promptInput.style.height = 'auto';
    el.promptInput.style.height = Math.min(el.promptInput.scrollHeight, 180) + 'px';
  }

  function openMobileSidebar() {
    if (isMobileViewport()) {
      el.sidebar.classList.add('open');
      el.backdrop.classList.add('open');
    } else {
      el.sidebar.classList.toggle('collapsed');
    }
  }

  function closeMobileSidebar() {
    el.sidebar.classList.remove('open');
    el.backdrop.classList.remove('open');
  }

  /** Populate the slash-command autocomplete popup above the composer. */
  function renderSlashMenu(filter = '') {
    const cmds = state.commands?.length ? state.commands : [
      { name: 'plan', description: 'Draft a step-by-step plan before editing' },
      { name: 'compact', description: 'Summarize history to free up context' },
      { name: 'goal', description: 'Work persistently until the goal is achieved' },
      { name: 'grill-me', description: 'Interview me to resolve design decisions' },
      { name: 'boost', description: 'Deep multi-perspective reasoning' },
    ];
    const q = filter.toLowerCase();
    const matches = cmds.filter((c) => !q || c.name.toLowerCase().includes(q));
    if (!matches.length) {
      el.slashMenu.classList.add('hidden');
      return;
    }
    el.slashMenu.innerHTML = '';
    for (const c of matches) {
      const btn = document.createElement('button');
      btn.className = 'slash-item';
      btn.type = 'button';
      btn.innerHTML = `<span class="slash-cmd">/${escapeHtml(c.name)}</span><span class="slash-desc">${escapeHtml(c.description || '')}</span>`;
      btn.addEventListener('click', () => {
        el.promptInput.value = `/${c.name} `;
        el.slashMenu.classList.add('hidden');
        el.promptInput.focus();
      });
      el.slashMenu.appendChild(btn);
    }
    el.slashMenu.classList.remove('hidden');
  }

  // ---------- Event Wiring ----------

  el.btnNewChat.addEventListener('click', () => createNewChat(true));
  el.btnRefreshSessions.addEventListener('click', () => {
    fetchHealth();
    refreshSessions();
  });
  el.sessionSearch.addEventListener('input', renderSessionList);

  el.btnOpenSidebar.addEventListener('click', openMobileSidebar);
  el.btnCloseSidebar.addEventListener('click', closeMobileSidebar);
  el.backdrop.addEventListener('click', closeMobileSidebar);

  el.btnControlsToggle.addEventListener('click', () => {
    el.controlsBar.classList.toggle('open');
  });

  el.btnPendingAlert.addEventListener('click', () => {
    el.permissionsDock.scrollIntoView({ behavior: 'smooth' });
  });

  el.btnReconnectHost.addEventListener('click', async () => {
    if (state.target === 'ollama') return;
    const hostLabel = state.hosts[state.target]?.label || state.target;
    toast(`Reconnecting ${hostLabel}…`);
    try {
      const status = await api(`/api/acp/${state.target}/reconnect`, { method: 'POST' });
      state.hosts[state.target] = status;
      updateHostBadges();
      toast(`${hostLabel} reconnected`);
      await createNewChat(false);
    } catch (err) {
      toast(`Reconnect failed: ${err.message}`, true);
    }
  });

  function applyWideMode() {
    document.body.classList.toggle('wide-mode', state.wideMode);
    el.btnWideToggle.textContent = `Wide: ${state.wideMode ? 'On' : 'Off'}`;
  }
  applyWideMode();
  el.btnWideToggle.addEventListener('click', () => {
    state.wideMode = !state.wideMode;
    localStorage.setItem('portal.wideMode', state.wideMode ? '1' : '0');
    applyWideMode();
  });

  el.selectCwd.addEventListener('change', async () => {
    state.activeCwd = el.selectCwd.value;
    await createNewChat(false);
  });

  el.selectModel.addEventListener('change', async () => {
    if (state.target === 'ollama') {
      state.ollamaModel = el.selectModel.value;
      localStorage.setItem('portal.ollamaModel', state.ollamaModel);
      el.sessionSubtitle.textContent = state.ollamaModel;
      if (state.activeSessionId) {
        await api(`/api/ollama/threads/${state.activeSessionId}`, {
          method: 'PATCH',
          body: JSON.stringify({ model: state.ollamaModel }),
        });
        refreshSessions();
      }
      renderControls();
    } else {
      await setAcpConfig('model', el.selectModel.value);
    }
  });

  el.selectThinking.addEventListener('change', () => setAcpConfig('thought_level', el.selectThinking.value));
  el.selectMode.addEventListener('change', () => setAcpConfig('mode', el.selectMode.value));
  el.btnAutoApprove.addEventListener('click', () => setAcpConfig('auto_approve', !state.autoApprove));

  el.btnSysprompt.addEventListener('click', () => {
    el.syspromptInput.value = state.ollamaSystemPrompt || '';
    el.modalSysprompt.classList.remove('hidden');
    el.syspromptInput.focus();
  });
  el.btnSyspromptCancel.addEventListener('click', () => el.modalSysprompt.classList.add('hidden'));
  el.btnSyspromptSave.addEventListener('click', async () => {
    state.ollamaSystemPrompt = el.syspromptInput.value;
    el.modalSysprompt.classList.add('hidden');
    if (state.activeSessionId && state.target === 'ollama') {
      await api(`/api/ollama/threads/${state.activeSessionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ systemPrompt: state.ollamaSystemPrompt }),
      });
      toast('System prompt saved');
    }
  });

  el.btnSend.addEventListener('click', sendCurrentPrompt);
  el.btnCancel.addEventListener('click', cancelCurrentTurn);

  el.btnSlash.addEventListener('click', () => {
    if (el.slashMenu.classList.contains('hidden')) {
      renderSlashMenu('');
    } else {
      el.slashMenu.classList.add('hidden');
    }
  });

  el.promptInput.addEventListener('input', () => {
    autoSizeTextarea();
    const val = el.promptInput.value;
    if (state.target !== 'ollama' && val.startsWith('/') && !val.includes(' ')) {
      renderSlashMenu(val.slice(1));
    } else {
      el.slashMenu.classList.add('hidden');
    }
  });

  el.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
      e.preventDefault();
      sendCurrentPrompt();
    } else if (e.key === 'Escape') {
      el.slashMenu.classList.add('hidden');
      if (state.running) cancelCurrentTurn();
    }
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      createNewChat(false);
    } else if (e.key === 'Escape' && !el.modalSysprompt.classList.contains('hidden')) {
      el.modalSysprompt.classList.add('hidden');
    }
  });

  // Delegated Copy button on rendered Markdown code blocks
  el.messagesInner.addEventListener('click', async (e) => {
    const btn = e.target.closest('.code-copy-btn');
    if (!btn) return;
    try {
      const code = decodeURIComponent(btn.dataset.copy || '');
      await navigator.clipboard.writeText(code);
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    } catch (_) {
      toast('Copy failed', true);
    }
  });

  // Register minimal network-only service worker for PWA installability
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // ---------- Bootstrap ----------
  (async function init() {
    await fetchHealth();
    connectWs();
    const initialTarget = state.target || getAllTargetIds()[0] || '';
    if (initialTarget) {
      await switchTarget(initialTarget);
    }
  })();
})();
