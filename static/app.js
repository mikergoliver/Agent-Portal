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
    ollama: { enabled: true, id: 'ollama', label: 'Ollama Local', subtitle: 'Local LLMs', accent: '#34d399', online: false, models: [], runningModels: [], knowledge: [], kiwix: { enabled: false, archiveCount: 0, archives: [] } },
    snippets: [],
    bookstack: { enabled: false, baseUrl: '', books: [] },
    tts: { enabled: false, voice: localStorage.getItem('portal.ttsVoice') || 'bf_emma', speed: 1.0, voices: [] },
    ttsAutoSpeak: localStorage.getItem('portal.ttsAuto') === '1',
    ttsSpeakingIdx: null,
    ttsAudioCtx: null,
    ttsSourceNode: null,
    ttsAudio: null,
    ttsObjectUrl: null,
    ttsAbortController: null,
    ttsStream: {
      active: false,
      msgIdx: null,
      cursor: 0,
      queue: [],
      playing: false,
      gen: 0,
    },
    sessionsByTarget: {},
    activeSessionId: null, // Active ACP sessionId or Ollama threadId
    activeCwd: '~',
    activeTitle: 'New Session',
    configOptions: [],
    commands: [],
    usage: {},
    autoApprove: false,
    ollamaModel: localStorage.getItem('portal.ollamaModel') || '',
    ollamaKnowledge: localStorage.getItem('portal.ollamaKnowledge') || 'auto',
    ollamaSystemPrompt: '',
    messages: [],
    pendingImages: [], // [{ name, mimeType, data, dataUrl }]
    running: false,
    pendingPermissions: {}, // permId -> permission object across all hosts
    ws: null,
    wsReconnectTimer: null,
    wideMode: localStorage.getItem('portal.wideMode') === '1',
    notifyEnabled: localStorage.getItem('portal.notify') === '1',
    voiceRecognition: null,
    voiceListening: false,
    voiceIgnoreResults: false,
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
    ctrlKnowledgeWrap: $('ctrl-knowledge-wrap'),
    ctrlSyspromptWrap: $('ctrl-sysprompt-wrap'),
    ctrlVramWrap: $('ctrl-vram-wrap'),
    ctrlVoiceWrap: $('ctrl-voice-wrap'),
    selectCwd: $('select-cwd'),
    selectModel: $('select-model'),
    selectThinking: $('select-thinking'),
    selectMode: $('select-mode'),
    selectKnowledge: $('select-knowledge'),
    selectVoice: $('select-voice'),
    btnAutoApprove: $('btn-auto-approve'),
    autoApproveLabel: $('auto-approve-label'),
    btnSysprompt: $('btn-sysprompt'),
    btnVram: $('btn-vram'),
    vramLabel: $('vram-label'),
    usageMeter: $('usage-meter'),
    messagesContainer: $('messages-container'),
    messagesInner: $('messages-inner'),
    permissionsDock: $('permissions-dock'),
    btnPendingAlert: $('btn-pending-alert'),
    btnTtsAuto: $('btn-tts-auto'),
    btnNotify: $('btn-notify'),
    btnExport: $('btn-export'),
    composerBox: $('composer-box'),
    attachmentStrip: $('attachment-strip'),
    btnAttach: $('btn-attach'),
    fileAttach: $('file-attach'),
    btnVoice: $('btn-voice'),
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
    modalExport: $('modal-export'),
    exportTitleInput: $('export-title-input'),
    exportToolsWrap: $('export-tools-wrap'),
    exportIncludeTools: $('export-include-tools'),
    btnExportCopy: $('btn-export-copy'),
    btnExportDownload: $('btn-export-download'),
    exportBookstackSection: $('export-bookstack-section'),
    exportBookSelect: $('export-book-select'),
    btnExportBookstack: $('btn-export-bookstack'),
    btnExportClose: $('btn-export-close'),
    exportCloseOnly: $('export-close-only'),
    btnExportCloseAlt: $('btn-export-close-alt'),
    modalLightbox: $('modal-lightbox'),
    lightboxImg: $('lightbox-img'),
    toastContainer: $('toast-container'),
  };

  // ---------- Viewport & Networking Helpers ----------

  function isMobileViewport() {
    return window.matchMedia('(max-width: 899px)').matches;
  }

  /** Display a transient toast banner in the top-right corner (with optional link). */
  function toast(msg, isError = false, link = null) {
    const div = document.createElement('div');
    div.className = 'toast' + (isError ? ' error' : '');
    div.textContent = msg;
    if (link && link.url) {
      const a = document.createElement('a');
      a.href = link.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = link.label || 'Open →';
      div.appendChild(a);
    }
    el.toastContainer.appendChild(div);
    setTimeout(() => div.remove(), isError ? 5000 : (link ? 6500 : 2800));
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

    // Split out fenced code blocks (```lang ... ```) before parsing prose blocks.
    // Handles fences indented inside list items per CommonMark, stripping shared
    // leading indentation and closing-fence whitespace so Copy pastes cleanly.
    const blocks = [];
    const fenceRe = /^([ \t]*)```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;
    let lastIdx = 0;
    let match;
    while ((match = fenceRe.exec(src)) !== null) {
      if (match.index > lastIdx) {
        blocks.push({ type: 'text', value: src.slice(lastIdx, match.index) });
      }
      let code = match[3].replace(/\n$/, '');
      const fenceIndent = match[1].replace(/\t/g, '  ').length;
      if (fenceIndent > 0) {
        const lines = code.split('\n').map((l) =>
          l.replace(/^\t+/, (m) => '  '.repeat(m.length))
        );
        const nonEmptyIndents = lines
          .filter((l) => l.trim().length > 0)
          .map((l) => l.match(/^[ ]*/)[0].length);
        const stripLen = nonEmptyIndents.length
          ? Math.max(fenceIndent, Math.min(...nonEmptyIndents))
          : fenceIndent;
        const stripRe = new RegExp(`^[ ]{1,${stripLen}}`);
        code = lines.map((l) => l.replace(stripRe, '')).join('\n');
      }
      blocks.push({ type: 'code', lang: match[2] || 'text', value: code });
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

      // Ollama threads are stored locally in SQLite and can be renamed or deleted from the UI
      if (state.target === 'ollama') {
        const actions = document.createElement('div');
        actions.className = 'session-actions';

        const editBtn = document.createElement('button');
        editBtn.className = 'session-edit-btn';
        editBtn.title = 'Rename thread';
        editBtn.textContent = '✎';
        editBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          await renameOllamaThread(id, item.title || '');
        });

        const del = document.createElement('button');
        del.className = 'session-del-btn';
        del.title = 'Delete thread';
        del.textContent = '✕';
        del.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          if (!confirm(`Delete "${item.title}"?`)) return;
          await deleteOllamaThread(id);
        });

        actions.append(editBtn, del);
        row.appendChild(actions);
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
    const hasKnowledge = Boolean((state.ollama.knowledge && state.ollama.knowledge.length) || state.ollama.kiwix?.enabled);
    el.ctrlKnowledgeWrap.classList.toggle('hidden', !isOllama || !hasKnowledge);
    el.ctrlSyspromptWrap.classList.toggle('hidden', !isOllama);
    el.ctrlVramWrap.classList.toggle('hidden', !isOllama);
    el.btnSlash.classList.remove('hidden');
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
      if (hasKnowledge) {
        const kbList = state.ollama.knowledge || [];
        const kiwixEnabled = Boolean(state.ollama.kiwix?.enabled);
        const kiwixCount = Number(state.ollama.kiwix?.archiveCount) || 0;
        const validIds = new Set([
          'auto',
          'none',
          ...(kbList.length ? ['all'] : []),
          ...(kiwixEnabled ? ['kiwix'] : []),
          ...kbList.map((k) => k.id),
        ]);
        if (!validIds.has(state.ollamaKnowledge)) {
          state.ollamaKnowledge = 'auto';
        }
        el.selectKnowledge.innerHTML = '';
        const baseOpts = [
          { value: 'auto', label: 'Auto (Model Default)' },
          { value: 'none', label: 'Off (Fastest)' },
        ];
        if (kiwixEnabled) {
          baseOpts.push({
            value: 'kiwix',
            label: kiwixCount ? `Kiwix Offline (${kiwixCount} ZIMs)` : 'Kiwix Offline',
          });
        }
        if (kbList.length) {
          baseOpts.push({ value: 'all', label: `All Knowledge (${kbList.length})` });
        }
        for (const o of baseOpts) {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.label;
          if (o.value === state.ollamaKnowledge) opt.selected = true;
          el.selectKnowledge.appendChild(opt);
        }
        for (const kb of kbList) {
          const opt = document.createElement('option');
          opt.value = kb.id;
          opt.textContent = kb.name;
          if (kb.id === state.ollamaKnowledge) opt.selected = true;
          el.selectKnowledge.appendChild(opt);
        }
      }
      el.usageMeter.classList.add('hidden');
      renderVramChip();
      el.promptInput.placeholder = `Chat with ${state.ollamaModel || 'Ollama'}… (type / for macros)`;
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
      const isLast = idx === state.messages.length - 1;
      const isStreamingThis = state.running && isLast;

      if (msg.role === 'user') {
        const imgs = msg.images || msg.meta?.images || [];
        if (imgs.length) {
          const imgWrap = document.createElement('div');
          imgWrap.className = 'msg-images';
          for (const img of imgs) {
            const src = img.dataUrl || `data:${img.mimeType || 'image/png'};base64,${img.data}`;
            const im = document.createElement('img');
            im.className = 'msg-img-thumb';
            im.src = src;
            im.alt = img.name || 'Attached image';
            imgWrap.appendChild(im);
          }
          bubble.appendChild(imgWrap);
        }
        if (msg.content) {
          const txt = document.createElement('div');
          txt.textContent = msg.content;
          bubble.appendChild(txt);
        }
      } else {
        if (msg.thinking) {
          const det = document.createElement('details');
          det.className = 'thinking-box';
          const isThinkingLive = isStreamingThis && !msg.content;
          if (isThinkingLive) det.open = true;
          const sum = document.createElement('summary');
          sum.textContent = isThinkingLive ? 'Thinking…' : 'Thought process';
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

        if (isStreamingThis) {
          const typing = document.createElement('div');
          typing.className = 'typing-indicator';
          typing.innerHTML = '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span><span>Working…</span>';
          bubble.appendChild(typing);
        }

        const hasMeta = Boolean(msg.meta && (msg.meta.tokPerSec || msg.meta.model));
        const showCopy = Boolean(!isStreamingThis && msg.content);
        const showRetry = Boolean(!state.running && state.target === 'ollama' && isLast && state.activeSessionId);

        if (hasMeta || showCopy || showRetry) {
          const footer = document.createElement('div');
          footer.className = 'msg-footer';

          if (hasMeta) {
            const meta = document.createElement('div');
            meta.className = 'msg-meta';
            const parts = [];
            if (msg.meta.model) parts.push(msg.meta.model);
            if (msg.meta.tokens) parts.push(`${msg.meta.tokens} tok`);
            if (msg.meta.tokPerSec) parts.push(`${msg.meta.tokPerSec} tok/s`);
            if (msg.meta.cancelled) parts.push('stopped');
            meta.textContent = parts.join(' · ');
            footer.appendChild(meta);
          }

          if (showCopy || showRetry) {
            const acts = document.createElement('div');
            acts.className = 'msg-actions';
            if (showRetry) {
              const retryBtn = document.createElement('button');
              retryBtn.className = 'msg-action-btn';
              retryBtn.type = 'button';
              retryBtn.dataset.retryOllama = '1';
              retryBtn.title = 'Regenerate reply using currently selected model';
              retryBtn.textContent = '↻ Retry';
              acts.appendChild(retryBtn);
            }
            if (showCopy) {
              const speakBtn = document.createElement('button');
              const isSpeaking = state.ttsSpeakingIdx === idx;
              speakBtn.className = 'msg-action-btn' + (isSpeaking ? ' speaking' : '');
              speakBtn.type = 'button';
              speakBtn.dataset.speakMsg = String(idx);
              speakBtn.title = isSpeaking ? 'Stop speaking' : 'Read reply aloud';
              speakBtn.textContent = isSpeaking ? '⏹ Stop' : '🔊 Speak';
              acts.appendChild(speakBtn);

              const copyBtn = document.createElement('button');
              copyBtn.className = 'msg-action-btn';
              copyBtn.type = 'button';
              copyBtn.dataset.copyMsg = String(idx);
              copyBtn.title = 'Copy full reply as Markdown';
              copyBtn.textContent = 'Copy';
              acts.appendChild(copyBtn);
            }
            footer.appendChild(acts);
          }

          bubble.appendChild(footer);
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

  let lastHealthFetchAt = 0;
  let wsConnectedOnce = false;

  /** Fetch portal metadata, host statuses, Ollama models, and any pending permissions. */
  async function fetchHealth({ force = true } = {}) {
    if (!force && Date.now() - lastHealthFetchAt < 3000) return;
    try {
      const data = await api('/api/health');
      lastHealthFetchAt = Date.now();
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
      state.snippets = Array.isArray(data.snippets) ? data.snippets : [];
      state.bookstack = {
        ...state.bookstack,
        enabled: Boolean(data.bookstack?.enabled),
        baseUrl: data.bookstack?.baseUrl || '',
      };
      if (data.tts) {
        state.tts.enabled = Boolean(data.tts.enabled);
        state.tts.speed = Number(data.tts.speed) || 1.0;
        if (!localStorage.getItem('portal.ttsVoice') && data.tts.voice) {
          state.tts.voice = data.tts.voice;
        }
        if (state.tts.enabled && !state.tts.voices.length) {
          fetchTtsVoices();
        }
      }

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
      renderVramChip();
      if (state.target) renderControls();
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
    state.pendingImages = [];
    renderAttachmentStrip();
    stopSpeaking(false);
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
    } else {
      fetchHealth({ force: false });
      if (state.sessionsByTarget.ollama?.length) {
        await openSession(state.sessionsByTarget.ollama[0].id);
      }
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
    stopSpeaking(false);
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

  async function renameOllamaThread(id, currentTitle) {
    const next = window.prompt('Rename conversation:', currentTitle || '');
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === currentTitle) return;
    try {
      await api(`/api/ollama/threads/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: trimmed }),
      });
      if (state.activeSessionId === id && state.target === 'ollama') {
        state.activeTitle = trimmed;
        el.sessionTitle.textContent = trimmed;
      }
      await refreshSessions();
      toast('Thread renamed');
    } catch (err) {
      toast(`Rename failed: ${err.message}`, true);
    }
  }

  async function regenerateOllamaReply() {
    if (state.target !== 'ollama' || !state.activeSessionId || state.running) return;
    try {
      await api(`/api/ollama/threads/${state.activeSessionId}/regenerate`, {
        method: 'POST',
        body: JSON.stringify({ model: state.ollamaModel, knowledge: state.ollamaKnowledge }),
      });
    } catch (err) {
      toast(`Retry failed: ${err.message}`, true);
    }
  }

  function renderVramChip() {
    if (!el.btnVram || !el.vramLabel) return;
    const list = state.ollama.runningModels || [];
    if (!list.length) {
      el.btnVram.classList.remove('vram-loaded');
      el.vramLabel.textContent = 'Idle';
      el.btnVram.title = 'No model currently loaded in VRAM (click to refresh)';
      return;
    }
    const totalVram = list.reduce((acc, m) => acc + (Number(m.vramGb) || Number(m.sizeGb) || 0), 0);
    const label = list.length === 1
      ? `${list[0].name} (${totalVram.toFixed(1)} GB) · Unload`
      : `${list.length} models (${totalVram.toFixed(1)} GB) · Unload`;
    el.btnVram.classList.add('vram-loaded');
    el.vramLabel.textContent = label;
    el.btnVram.title = 'Click to evict loaded model(s) from VRAM immediately';
  }

  async function refreshOllamaPs() {
    if (state.ollama.enabled === false) return;
    try {
      const res = await api('/api/ollama/ps');
      state.ollama.runningModels = res.runningModels || [];
      renderVramChip();
    } catch (_) {}
  }

  async function unloadOllamaVram() {
    const loaded = state.ollama.runningModels || [];
    if (!loaded.length) {
      await refreshOllamaPs();
      toast('VRAM is already idle');
      return;
    }
    el.vramLabel.textContent = 'Unloading…';
    try {
      const res = await api('/api/ollama/unload', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      state.ollama.runningModels = res.runningModels || [];
      renderVramChip();
      toast('Unloaded Ollama VRAM');
    } catch (err) {
      renderVramChip();
      toast(`Unload failed: ${err.message}`, true);
    }
  }

  // ---------- Image Attachment Helpers ----------

  function renderAttachmentStrip() {
    if (!el.attachmentStrip) return;
    if (!state.pendingImages.length) {
      el.attachmentStrip.classList.add('hidden');
      el.attachmentStrip.innerHTML = '';
      return;
    }
    el.attachmentStrip.classList.remove('hidden');
    el.attachmentStrip.innerHTML = '';
    state.pendingImages.forEach((img, idx) => {
      const chip = document.createElement('div');
      chip.className = 'attach-chip';

      const thumb = document.createElement('img');
      thumb.src = img.dataUrl;
      thumb.alt = img.name;

      const name = document.createElement('span');
      name.className = 'attach-chip-name';
      name.textContent = img.name;

      const rm = document.createElement('button');
      rm.className = 'attach-chip-rm';
      rm.type = 'button';
      rm.title = 'Remove attachment';
      rm.textContent = '✕';
      rm.addEventListener('click', () => {
        state.pendingImages.splice(idx, 1);
        renderAttachmentStrip();
      });

      chip.append(thumb, name, rm);
      el.attachmentStrip.appendChild(chip);
    });
  }

  function processImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.onload = () => {
        const origDataUrl = String(reader.result || '');
        const img = new Image();
        img.onerror = () => reject(new Error('Unsupported image format'));
        img.onload = () => {
          const maxDim = 1600;
          let { width, height } = img;
          const needsResize = width > maxDim || height > maxDim || file.size > 1200000;
          if (!needsResize && origDataUrl.startsWith('data:')) {
            const comma = origDataUrl.indexOf(',');
            const mime = file.type || 'image/png';
            resolve({
              name: file.name || 'image.png',
              mimeType: mime,
              data: origDataUrl.slice(comma + 1),
              dataUrl: origDataUrl,
            });
            return;
          }
          if (width > maxDim || height > maxDim) {
            const scale = maxDim / Math.max(width, height);
            width = Math.round(width * scale);
            height = Math.round(height * scale);
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          const outMime = file.type === 'image/png' && file.size < 800000 ? 'image/png' : 'image/jpeg';
          const outUrl = canvas.toDataURL(outMime, 0.85);
          const comma = outUrl.indexOf(',');
          resolve({
            name: file.name || (outMime === 'image/png' ? 'image.png' : 'image.jpg'),
            mimeType: outMime,
            data: outUrl.slice(comma + 1),
            dataUrl: outUrl,
          });
        };
        img.src = origDataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.type && f.type.startsWith('image/'));
    if (!files.length) return;
    for (const f of files) {
      if (state.pendingImages.length >= 4) {
        toast('Max 4 images per message', true);
        break;
      }
      try {
        const processed = await processImageFile(f);
        state.pendingImages.push(processed);
      } catch (err) {
        toast(`Image failed: ${err.message}`, true);
      }
    }
    renderAttachmentStrip();
  }

  // ---------- Browser / PWA Notifications ----------

  function syncNotifyButton() {
    if (!el.btnNotify) return;
    const supported = 'Notification' in window;
    const active = supported && state.notifyEnabled && Notification.permission === 'granted';
    el.btnNotify.classList.toggle('active', active);
    el.btnNotify.setAttribute('aria-pressed', String(active));
    el.btnNotify.title = active
      ? 'Notifications enabled (click to mute)'
      : 'Enable notifications for approvals & finished turns';
  }

  async function toggleNotifications() {
    if (!('Notification' in window)) {
      toast('Browser notifications are not supported on this device', true);
      return;
    }
    if (state.notifyEnabled && Notification.permission === 'granted') {
      state.notifyEnabled = false;
      localStorage.setItem('portal.notify', '0');
      syncNotifyButton();
      toast('Notifications muted');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm !== 'granted') {
      state.notifyEnabled = false;
      localStorage.setItem('portal.notify', '0');
      syncNotifyButton();
      toast('Notification permission denied in browser settings', true);
      return;
    }
    state.notifyEnabled = true;
    localStorage.setItem('portal.notify', '1');
    syncNotifyButton();
    toast('Notifications enabled for background alerts');
  }

  function fireNotification(title, body, tag = 'agy-portal') {
    if (!state.notifyEnabled || !('Notification' in window) || Notification.permission !== 'granted') {
      return;
    }
    if (!document.hidden && document.hasFocus()) {
      return;
    }
    const opts = {
      body: String(body || '').slice(0, 180),
      icon: '/static/icon.svg',
      badge: '/static/icon.svg',
      tag,
    };
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then((reg) => {
          if (reg && reg.showNotification) return reg.showNotification(title, opts);
          new Notification(title, opts);
        })
        .catch(() => {
          try { new Notification(title, opts); } catch (_) {}
        });
    } else {
      try { new Notification(title, opts); } catch (_) {}
    }
  }

  // ---------- Voice Dictation ----------

  function initVoiceDictation() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec || !el.btnVoice) return;
    el.btnVoice.classList.remove('hidden');

    let baseText = '';
    const rec = new SpeechRec();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = navigator.language || 'en-US';

    rec.onstart = () => {
      state.voiceIgnoreResults = false;
      state.voiceListening = true;
      baseText = el.promptInput.value;
      if (baseText && !baseText.endsWith(' ') && !baseText.endsWith('\n')) {
        baseText += ' ';
      }
      el.btnVoice.classList.add('recording');
      el.btnVoice.setAttribute('aria-pressed', 'true');
      el.btnVoice.title = 'Stop voice dictation';
    };

    rec.onresult = (event) => {
      if (state.voiceIgnoreResults) return;
      let transcript = '';
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      el.promptInput.value = baseText + transcript;
      autoSizeTextarea();
    };

    rec.onerror = (event) => {
      if (event.error && event.error !== 'no-speech' && event.error !== 'aborted') {
        toast(`Voice input error: ${event.error}`, true);
      }
    };

    rec.onend = () => {
      state.voiceListening = false;
      el.btnVoice.classList.remove('recording');
      el.btnVoice.setAttribute('aria-pressed', 'false');
      el.btnVoice.title = 'Voice dictation';
    };

    state.voiceRecognition = rec;
  }

  function toggleVoiceDictation() {
    if (!state.voiceRecognition) return;
    primeTtsAudio();
    if (state.voiceListening) {
      state.voiceRecognition.stop();
    } else {
      try {
        state.voiceIgnoreResults = false;
        state.voiceRecognition.start();
      } catch (err) {
        toast(`Could not start voice input: ${err.message}`, true);
      }
    }
  }

  // ---------- Neural Text-to-Speech (Kokoro + Browser Fallback) ----------

  const VOICE_LABELS = {
    bf_emma: 'Emma (UK Female)',
    bf_isabella: 'Isabella (UK Female)',
    bf_alice: 'Alice (UK Female)',
    bf_lily: 'Lily (UK Female)',
    bm_george: 'George (UK Male)',
    bm_lewis: 'Lewis (UK Male)',
    bm_daniel: 'Daniel (UK Male)',
    bm_fable: 'Fable (UK Male)',
    af_heart: 'Heart (US Female)',
    af_bella: 'Bella (US Female)',
    af_nova: 'Nova (US Female)',
    af_sky: 'Sky (US Female)',
    am_michael: 'Michael (US Male)',
    am_adam: 'Adam (US Male)',
    am_echo: 'Echo (US Male)',
  };

  /** Unlock Web Audio API inside a synchronous user gesture so mobile browsers allow async Auto-speak. */
  function primeTtsAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        if (!state.ttsAudioCtx) {
          state.ttsAudioCtx = new AC();
        }
        if (state.ttsAudioCtx.state === 'suspended') {
          state.ttsAudioCtx.resume().catch(() => {});
        }
        // Play a 1-sample silent buffer synchronously to permanently unlock iOS/Android playback
        const buf = state.ttsAudioCtx.createBuffer(1, 1, 22050);
        const src = state.ttsAudioCtx.createBufferSource();
        src.buffer = buf;
        src.connect(state.ttsAudioCtx.destination);
        src.start(0);
      }
    } catch (_) {}
    if (!state.ttsAudio) {
      state.ttsAudio = new Audio();
      state.ttsAudio.preload = 'auto';
    }
  }

  function syncTtsAutoButton() {
    if (!el.btnTtsAuto) return;
    el.btnTtsAuto.classList.toggle('active', state.ttsAutoSpeak);
    el.btnTtsAuto.setAttribute('aria-pressed', String(state.ttsAutoSpeak));
    el.btnTtsAuto.title = state.ttsAutoSpeak
      ? 'Auto-speak replies ON (click to turn off)'
      : 'Auto-speak replies OFF (click to enable)';
  }

  function renderVoiceSelector() {
    if (!el.ctrlVoiceWrap || !el.selectVoice) return;
    if (!state.tts.enabled || !state.tts.voices.length) {
      el.ctrlVoiceWrap.classList.add('hidden');
      return;
    }
    el.ctrlVoiceWrap.classList.remove('hidden');
    const preferredOrder = [
      'bf_emma', 'bm_george', 'bf_isabella', 'bm_lewis', 'bm_daniel',
      'af_heart', 'af_bella', 'af_nova', 'am_michael', 'am_adam',
    ];
    const available = new Set(state.tts.voices);
    const ordered = [
      ...preferredOrder.filter((v) => available.has(v)),
      ...state.tts.voices.filter((v) => !preferredOrder.includes(v) && /^(bf|bm|af|am)_/.test(v)),
    ];
    const finalList = ordered.length ? ordered : state.tts.voices;
    if (!finalList.includes(state.tts.voice)) {
      state.tts.voice = finalList[0];
    }
    el.selectVoice.innerHTML = '';
    for (const v of finalList) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = VOICE_LABELS[v] || v;
      if (v === state.tts.voice) opt.selected = true;
      el.selectVoice.appendChild(opt);
    }
  }

  async function fetchTtsVoices() {
    try {
      const res = await api('/api/tts/voices');
      if (res.enabled && Array.isArray(res.voices)) {
        state.tts.voices = res.voices;
        renderVoiceSelector();
      }
    } catch (_) {}
  }

  function stopSpeaking(reRender = true) {
    state.ttsStream.gen += 1;
    state.ttsStream.active = false;
    state.ttsStream.msgIdx = null;
    state.ttsStream.cursor = 0;
    state.ttsStream.queue = [];
    state.ttsStream.playing = false;

    if (state.ttsAbortController) {
      try { state.ttsAbortController.abort(); } catch (_) {}
      state.ttsAbortController = null;
    }
    if (state.ttsSourceNode) {
      try {
        state.ttsSourceNode.onended = null;
        state.ttsSourceNode.stop();
        state.ttsSourceNode.disconnect();
      } catch (_) {}
      state.ttsSourceNode = null;
    }
    if (state.ttsAudio) {
      try {
        state.ttsAudio.pause();
        state.ttsAudio.currentTime = 0;
      } catch (_) {}
    }
    if (state.ttsObjectUrl) {
      URL.revokeObjectURL(state.ttsObjectUrl);
      state.ttsObjectUrl = null;
    }
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    const wasSpeaking = state.ttsSpeakingIdx !== null;
    state.ttsSpeakingIdx = null;
    if (reRender && wasSpeaking) {
      renderMessages(false);
    }
  }

  function cleanTtsChunk(raw) {
    return String(raw || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/[*_~|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function splitIntoSpeakChunks(cleanText, maxLen = 260) {
    if (!cleanText) return [];
    const chunks = [];
    let rest = cleanText;
    while (rest.length > maxLen) {
      // Find a clean sentence boundary before maxLen
      const slice = rest.slice(0, maxLen);
      let cut = -1;
      const re = /[.!?](?:["')\]])?(?:\s+|$)/g;
      let m;
      while ((m = re.exec(slice)) !== null) {
        if (m.index > 20) cut = m.index + m[0].length;
      }
      if (cut < 0) {
        // Fall back to comma/semicolon or space
        const comma = slice.lastIndexOf(', ');
        const space = slice.lastIndexOf(' ');
        cut = comma > 40 ? comma + 2 : (space > 20 ? space + 1 : maxLen);
      }
      const part = rest.slice(0, cut).trim();
      if (part) chunks.push(part);
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
  }

  async function fetchTtsAudioBuffer(text, signal) {
    const resp = await fetch('/api/tts/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        voice: state.tts.voice,
        speed: state.tts.speed,
      }),
      signal,
    });
    if (!resp.ok) {
      throw new Error(`TTS HTTP ${resp.status}`);
    }
    const arrayBuf = await resp.arrayBuffer();
    if (signal.aborted) return null;

    const ctx = state.ttsAudioCtx;
    if (ctx) {
      try {
        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
        return { kind: 'webaudio', audioBuf };
      } catch (_) {
        // Fall through to Blob playback
      }
    }
    return { kind: 'blob', blob: new Blob([arrayBuf], { type: 'audio/mpeg' }) };
  }

  function kickTtsPrefetch(gen) {
    const stream = state.ttsStream;
    if (stream.gen !== gen) return;
    if (!state.ttsAbortController) {
      state.ttsAbortController = new AbortController();
    }
    const signal = state.ttsAbortController.signal;
    // Fetch 1 chunk at a time so the very first sentence gets 100% synthesis priority,
    // while sentence N+1 still pre-fetches cleanly in the background as sentence N plays.
    let inFlight = 0;
    for (const item of stream.queue) {
      if (item.started) {
        if (!item.done) inFlight++;
        continue;
      }
      if (inFlight >= 1) break;
      item.started = true;
      inFlight++;
      item.promise = fetchTtsAudioBuffer(item.text, signal)
        .then((res) => {
          item.done = true;
          return res;
        })
        .catch((err) => {
          item.done = true;
          item.error = err;
          return null;
        });
    }
  }

  function playDecodedTtsItem(decoded, gen) {
    return new Promise((resolve, reject) => {
      if (state.ttsStream.gen !== gen || !decoded) {
        resolve();
        return;
      }
      if (decoded.kind === 'webaudio' && state.ttsAudioCtx) {
        const ctx = state.ttsAudioCtx;
        const src = ctx.createBufferSource();
        src.buffer = decoded.audioBuf;
        src.connect(ctx.destination);
        state.ttsSourceNode = src;
        src.onended = () => {
          if (state.ttsSourceNode === src) state.ttsSourceNode = null;
          resolve();
        };
        try {
          src.start(0);
        } catch (err) {
          reject(err);
        }
        return;
      }

      const url = URL.createObjectURL(decoded.blob);
      state.ttsObjectUrl = url;
      const audio = state.ttsAudio || new Audio();
      state.ttsAudio = audio;
      audio.src = url;
      audio.onended = () => {
        if (state.ttsObjectUrl === url) {
          URL.revokeObjectURL(url);
          state.ttsObjectUrl = null;
        }
        resolve();
      };
      audio.onerror = () => {
        if (state.ttsObjectUrl === url) {
          URL.revokeObjectURL(url);
          state.ttsObjectUrl = null;
        }
        resolve();
      };
      audio.play().catch(reject);
    });
  }

  async function pumpTtsQueue(gen) {
    const stream = state.ttsStream;
    if (stream.playing || stream.gen !== gen) return;
    stream.playing = true;

    try {
      while (stream.gen === gen) {
        if (!stream.queue.length) {
          if (!stream.active) break;
          await new Promise((r) => setTimeout(r, 80));
          continue;
        }
        kickTtsPrefetch(gen);
        const item = stream.queue.shift();
        // Start prefetching next items immediately while current item finishes decoding/playing
        kickTtsPrefetch(gen);
        const decoded = await item.promise;
        if (stream.gen !== gen) return;
        if (item.error) {
          if (item.error.name === 'AbortError') return;
          throw item.error;
        }
        await playDecodedTtsItem(decoded, gen);
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && stream.gen === gen) {
        if (err?.name === 'NotAllowedError') {
          toast('Tap 🔊 Speak on the message to play audio (browser blocked autoplay)');
        }
      }
    } finally {
      if (stream.gen === gen) {
        stream.playing = false;
        if (!stream.active && !stream.queue.length) {
          state.ttsSpeakingIdx = null;
          state.ttsAbortController = null;
          renderMessages(false);
        }
      }
    }
  }

  function enqueueTtsChunks(chunks, msgIdx) {
    const stream = state.ttsStream;
    if (!chunks.length) return;
    if (state.ttsSpeakingIdx !== msgIdx) {
      state.ttsSpeakingIdx = msgIdx;
    }
    for (const text of chunks) {
      stream.queue.push({ text, started: false, done: false, promise: null, error: null });
    }
    kickTtsPrefetch(stream.gen);
    pumpTtsQueue(stream.gen);
  }

  /**
   * Incrementally extract completed sentences from a live streaming message
   * and queue them for low-latency Kokoro TTS playback.
   */
  function feedTtsStream(fullRawContent, msgIdx, flushAll = false) {
    if (!state.tts.enabled) {
      if (flushAll && fullRawContent) speakBrowserFallback(fullRawContent, msgIdx);
      return;
    }
    const stream = state.ttsStream;
    if (stream.msgIdx !== msgIdx) {
      stream.msgIdx = msgIdx;
      stream.cursor = 0;
    }
    const raw = String(fullRawContent || '');
    const remaining = raw.slice(stream.cursor);
    if (!remaining) {
      if (flushAll) stream.active = false;
      return;
    }

    // If inside an unclosed fenced code block while still streaming, wait for it to close
    const fenceCount = (remaining.match(/```/g) || []).length;
    if (!flushAll && fenceCount % 2 === 1) {
      return;
    }

    let extractUpTo = -1;
    if (flushAll) {
      extractUpTo = remaining.length;
    } else {
      // Look for sentence-ending punctuation followed by whitespace/newline, or paragraph break
      const minLen = stream.cursor === 0 ? 18 : 40;
      const re = /(?<![0-9])[.!?](?:["')\]])?(?:\s+)|\n\s*\n/g;
      let m;
      while ((m = re.exec(remaining)) !== null) {
        const endPos = m.index + m[0].length;
        if (endPos >= minLen) {
          extractUpTo = endPos;
          // Emit the very first sentence ASAP for minimal time-to-first-audio
          if (stream.cursor === 0) break;
        }
      }
      // Also flush on a single newline if a bullet/line is already long enough
      if (extractUpTo < 0 && remaining.length >= 90) {
        const nl = remaining.lastIndexOf('\n');
        if (nl >= 45) extractUpTo = nl + 1;
      }
    }

    if (extractUpTo > 0) {
      const slice = remaining.slice(0, extractUpTo);
      stream.cursor += extractUpTo;
      const cleaned = cleanTtsChunk(slice);
      if (cleaned) {
        const chunks = splitIntoSpeakChunks(cleaned, stream.cursor === extractUpTo ? 160 : 260);
        enqueueTtsChunks(chunks, msgIdx);
      }
    }

    if (flushAll) {
      stream.active = false;
    }
  }

  function speakBrowserFallback(rawText, msgIdx) {
    if (!('speechSynthesis' in window)) return;
    const clean = cleanTtsChunk(rawText).slice(0, 3000);
    if (!clean) return;
    const utter = new SpeechSynthesisUtterance(clean);
    utter.onend = () => {
      if (state.ttsSpeakingIdx === msgIdx) {
        state.ttsSpeakingIdx = null;
        renderMessages(false);
      }
    };
    utter.onerror = () => {
      if (state.ttsSpeakingIdx === msgIdx) {
        state.ttsSpeakingIdx = null;
        renderMessages(false);
      }
    };
    state.ttsSpeakingIdx = msgIdx;
    renderMessages(false);
    window.speechSynthesis.speak(utter);
  }

  async function speakMessage(rawText, msgIdx) {
    if (!rawText || !rawText.trim()) return;
    // Toggle off if already speaking this exact message
    if (state.ttsSpeakingIdx === msgIdx) {
      stopSpeaking(true);
      return;
    }
    stopSpeaking(false);
    primeTtsAudio();

    if (!state.tts.enabled) {
      speakBrowserFallback(rawText, msgIdx);
      return;
    }

    const cleaned = cleanTtsChunk(rawText);
    if (!cleaned) return;
    const chunks = splitIntoSpeakChunks(cleaned, 240);
    state.ttsStream.active = false;
    state.ttsStream.msgIdx = msgIdx;
    state.ttsSpeakingIdx = msgIdx;
    renderMessages(false);
    enqueueTtsChunks(chunks, msgIdx);
  }

  // ---------- Export Markdown & BookStack ----------

  function buildConversationMarkdown(title, includeTools = true) {
    const lines = [];
    const targetLabel = state.target === 'ollama'
      ? `${state.ollama.label || 'Ollama'} (${state.ollamaModel || 'unknown'})`
      : `${state.hosts[state.target]?.label || state.target} (${state.activeCwd})`;
    const nowIso = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    lines.push(`# ${title || 'Conversation'}`);
    lines.push('');
    lines.push(`> **Source:** ${targetLabel} · **Exported:** ${nowIso}`);
    lines.push('');

    for (const msg of state.messages) {
      if (msg.role === 'user') {
        lines.push('## Prompt');
        lines.push('');
        const imgs = msg.images || msg.meta?.images || [];
        if (imgs.length) {
          lines.push(`*Attached ${imgs.length} image${imgs.length > 1 ? 's' : ''}: ${imgs.map((i) => i.name || 'image').join(', ')}*`);
          lines.push('');
        }
        if (msg.content) {
          lines.push(msg.content);
          lines.push('');
        }
      } else {
        lines.push('## Response');
        lines.push('');
        if (includeTools && msg.toolCalls && msg.toolCalls.length) {
          lines.push('### Tool Calls');
          lines.push('');
          for (const tc of msg.toolCalls) {
            const label = tc.title || tc.name || 'tool';
            lines.push(`- **${tc.name || 'tool'}** (${tc.status || 'done'}): ${label}`);
            if (tc.args?.CommandLine) {
              lines.push('');
              lines.push('```bash');
              lines.push(tc.args.CommandLine);
              lines.push('```');
            }
          }
          lines.push('');
        }
        if (msg.content) {
          lines.push(msg.content);
          lines.push('');
        }
      }
    }
    return lines.join('\n').trim() + '\n';
  }

  async function openExportModal() {
    if (!state.messages.length) {
      toast('Nothing to export yet');
      return;
    }
    el.exportTitleInput.value = state.activeTitle || 'HomeLab Notes';
    const isAcp = state.target !== 'ollama';
    el.exportToolsWrap.classList.toggle('hidden', !isAcp);
    el.modalExport.classList.remove('hidden');

    if (state.bookstack.enabled) {
      el.exportBookstackSection.classList.remove('hidden');
      el.exportCloseOnly.classList.add('hidden');
      el.exportBookSelect.innerHTML = '<option value="">Loading books…</option>';
      try {
        if (!state.bookstack.books.length) {
          const res = await api('/api/bookstack/books');
          state.bookstack.books = res.books || [];
        }
        el.exportBookSelect.innerHTML = '';
        if (!state.bookstack.books.length) {
          el.exportBookSelect.innerHTML = '<option value="">No BookStack books found</option>';
        } else {
          const targetHint = state.target === 'ollama' ? 'homelab ai' : state.target.toLowerCase();
          for (const b of state.bookstack.books) {
            const opt = document.createElement('option');
            opt.value = String(b.id);
            opt.textContent = b.name;
            if (b.name.toLowerCase() === targetHint || b.name.toLowerCase().includes(targetHint)) {
              opt.selected = true;
            }
            el.exportBookSelect.appendChild(opt);
          }
        }
      } catch (err) {
        el.exportBookSelect.innerHTML = '<option value="">Could not load books</option>';
        toast(`BookStack load failed: ${err.message}`, true);
      }
    } else {
      el.exportBookstackSection.classList.add('hidden');
      el.exportCloseOnly.classList.remove('hidden');
    }
    el.exportTitleInput.focus();
  }

  function closeExportModal() {
    el.modalExport.classList.add('hidden');
  }

  async function saveToBookstack() {
    const bookId = Number(el.exportBookSelect.value);
    const title = el.exportTitleInput.value.trim() || state.activeTitle || 'Portal Note';
    if (!bookId) {
      toast('Select a BookStack book first', true);
      return;
    }
    const markdown = buildConversationMarkdown(title, el.exportIncludeTools.checked);
    el.btnExportBookstack.disabled = true;
    el.btnExportBookstack.textContent = 'Saving…';
    try {
      const res = await api('/api/bookstack/pages', {
        method: 'POST',
        body: JSON.stringify({
          bookId,
          name: title,
          markdown,
          tags: [
            { name: 'source', value: 'agy-portal' },
            { name: 'target', value: state.target || 'portal' },
          ],
        }),
      });
      closeExportModal();
      toast(`Saved "${res.name}" to BookStack`, false, { url: res.url, label: 'Open page →' });
    } catch (err) {
      toast(`BookStack save failed: ${err.message}`, true);
    } finally {
      el.btnExportBookstack.disabled = false;
      el.btnExportBookstack.textContent = 'Save to BookStack';
    }
  }

  /** Submit the composer text (and optional images) to the active ACP session or Ollama thread. */
  async function sendCurrentPrompt() {
    const text = el.promptInput.value.trim();
    const images = state.pendingImages.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
    if ((!text && !images.length) || state.running) return;

    if (state.voiceListening && state.voiceRecognition) {
      state.voiceIgnoreResults = true;
      state.voiceListening = false;
      try { state.voiceRecognition.abort(); } catch (_) {}
      el.btnVoice.classList.remove('recording');
      el.btnVoice.setAttribute('aria-pressed', 'false');
      el.btnVoice.title = 'Voice dictation';
    }
    primeTtsAudio();
    stopSpeaking(false);

    const savedImages = [...state.pendingImages];
    el.promptInput.value = '';
    state.pendingImages = [];
    renderAttachmentStrip();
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
          body: JSON.stringify({
            text,
            model: state.ollamaModel,
            knowledge: state.ollamaKnowledge,
            images,
          }),
        });
      } else {
        if (!state.activeSessionId) {
          await createNewChat(false);
        }
        if (!state.activeSessionId) return;
        await api(`/api/acp/${state.target}/sessions/${state.activeSessionId}/prompt`, {
          method: 'POST',
          body: JSON.stringify({ text, images }),
        });
      }
    } catch (err) {
      toast(`Send failed: ${err.message}`, true);
      el.promptInput.value = text;
      state.pendingImages = savedImages;
      renderAttachmentStrip();
      autoSizeTextarea();
    }
  }

  async function cancelCurrentTurn() {
    if (!state.activeSessionId) return;
    stopSpeaking(true);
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
      const toolTitle = p.toolCall?.title || p.toolCall?.name || 'tool';
      toast(`Approval needed on ${hostLabel}: ${p.toolCall?.name || 'tool'}`);
      fireNotification(`Approval needed on ${hostLabel}`, toolTitle, `perm-${p.permId}`);
      return;
    }

    if (ev.type === 'permission_resolved') {
      delete state.pendingPermissions[ev.permId];
      renderPermissionsDock();
      return;
    }

    if (ev.type === 'ollama_ps') {
      state.ollama.runningModels = ev.runningModels || [];
      renderVramChip();
      return;
    }

    // Background completion notifications (even if viewing another host/tab)
    if (ev.type === 'turn_end') {
      const hostLabel = state.hosts[ev.host]?.label || ev.host;
      const tTitle = ev.title || 'Session';
      fireNotification(
        ev.error ? `AGY error on ${hostLabel}` : `AGY finished on ${hostLabel}`,
        ev.error ? `${tTitle}: ${ev.error}` : tTitle,
        `turn-${ev.sessionId}`
      );
    } else if (ev.type === 'ollama_done') {
      if (Array.isArray(ev.runningModels)) {
        state.ollama.runningModels = ev.runningModels;
        renderVramChip();
      }
      fireNotification(
        ev.error ? 'Ollama error' : 'Ollama reply ready',
        ev.error ? `${ev.title || 'Chat'}: ${ev.error}` : (ev.title || 'Chat'),
        `ollama-${ev.threadId}`
      );
    }

    // ACP streaming events for the currently viewed session
    if (ev.host === state.target && ev.sessionId === state.activeSessionId) {
      if (ev.type === 'turn_start') {
        state.running = true;
        stopSpeaking(false);
        state.messages.push({ role: 'user', content: ev.userMessage || '', images: ev.images || [] });
        state.messages.push({ role: 'assistant', content: '', thinking: '', toolCalls: [] });
        if (state.ttsAutoSpeak) {
          state.ttsStream.active = true;
          state.ttsStream.msgIdx = state.messages.length - 1;
          state.ttsStream.cursor = 0;
        }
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
            const msg = ensureLiveAssistantMsg();
            msg.content += text;
            renderMessages();
            if (state.ttsAutoSpeak && state.ttsStream.active) {
              feedTtsStream(msg.content, state.messages.length - 1, false);
            }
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
        if (state.ttsAutoSpeak && !ev.error && state.messages.length) {
          const lastIdx = state.messages.length - 1;
          const lastMsg = state.messages[lastIdx];
          if (lastMsg?.role === 'assistant' && lastMsg.content) {
            feedTtsStream(lastMsg.content, lastIdx, true);
          } else {
            state.ttsStream.active = false;
          }
        } else {
          state.ttsStream.active = false;
        }
        return;
      }
    }

    // Ollama streaming events for the currently viewed thread
    if (state.target === 'ollama' && ev.threadId === state.activeSessionId) {
      if (ev.type === 'ollama_start') {
        state.running = true;
        stopSpeaking(false);
        const userMeta = ev.images && ev.images.length ? { images: ev.images } : {};
        state.messages.push({ role: 'user', content: ev.userMessage || '', meta: userMeta });
        state.messages.push({ role: 'assistant', content: '', thinking: '', meta: { model: ev.model } });
        if (state.ttsAutoSpeak) {
          state.ttsStream.active = true;
          state.ttsStream.msgIdx = state.messages.length - 1;
          state.ttsStream.cursor = 0;
        }
        renderControls();
        renderMessages();
        return;
      }

      if (ev.type === 'ollama_regenerate') {
        state.running = true;
        stopSpeaking(false);
        if (state.messages.length && state.messages[state.messages.length - 1].role === 'assistant') {
          state.messages.pop();
        }
        state.messages.push({ role: 'assistant', content: '', thinking: '', meta: { model: ev.model } });
        if (state.ttsAutoSpeak) {
          state.ttsStream.active = true;
          state.ttsStream.msgIdx = state.messages.length - 1;
          state.ttsStream.cursor = 0;
        }
        renderControls();
        renderMessages();
        return;
      }

      if (ev.type === 'ollama_chunk') {
        const msg = ensureLiveAssistantMsg();
        if (ev.thinking) msg.thinking += ev.thinking;
        if (ev.content) {
          msg.content += ev.content;
          if (state.ttsAutoSpeak && state.ttsStream.active) {
            feedTtsStream(msg.content, state.messages.length - 1, false);
          }
        }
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
        if (state.ttsAutoSpeak && !ev.error && msg.content) {
          feedTtsStream(msg.content, state.messages.length - 1, true);
        } else {
          state.ttsStream.active = false;
        }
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
      if (wsConnectedOnce) {
        fetchHealth({ force: false });
      }
      wsConnectedOnce = true;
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

  /** Populate the slash-command & custom-macro popup above the composer. */
  function renderSlashMenu(filter = '') {
    const q = filter.toLowerCase();
    const isOllama = state.target === 'ollama';
    const targetKey = (state.target || '').toLowerCase();

    const macros = (state.snippets || []).filter((s) => {
      const targets = s.targets || ['all'];
      const matchesTarget = targets.includes('all')
        || targets.includes(targetKey)
        || (isOllama ? targets.includes('ollama') : targets.includes('acp'));
      if (!matchesTarget) return false;
      return !q || s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q);
    });

    const rawCmds = isOllama ? [] : (state.commands?.length ? state.commands : [
      { name: 'plan', description: 'Draft a step-by-step plan before editing' },
      { name: 'compact', description: 'Summarize history to free up context' },
      { name: 'goal', description: 'Work persistently until the goal is achieved' },
      { name: 'grill-me', description: 'Interview me to resolve design decisions' },
      { name: 'boost', description: 'Deep multi-perspective reasoning' },
    ]);
    const cmds = rawCmds.filter((c) => !q || c.name.toLowerCase().includes(q));

    if (!macros.length && !cmds.length) {
      el.slashMenu.classList.add('hidden');
      return;
    }

    el.slashMenu.innerHTML = '';

    if (macros.length) {
      const lbl = document.createElement('div');
      lbl.className = 'slash-section-label';
      lbl.textContent = 'HomeLab Macros';
      el.slashMenu.appendChild(lbl);

      for (const m of macros) {
        const btn = document.createElement('button');
        btn.className = 'slash-item';
        btn.type = 'button';
        btn.innerHTML = `<span class="slash-cmd">/${escapeHtml(m.name)}</span><span class="slash-desc">${escapeHtml(m.description || m.prompt.slice(0, 60))}</span><span class="slash-badge">macro</span>`;
        btn.addEventListener('click', () => {
          el.promptInput.value = m.prompt;
          autoSizeTextarea();
          el.slashMenu.classList.add('hidden');
          el.promptInput.focus();
        });
        el.slashMenu.appendChild(btn);
      }
    }

    if (cmds.length) {
      const lbl = document.createElement('div');
      lbl.className = 'slash-section-label';
      lbl.textContent = 'Agent Commands';
      el.slashMenu.appendChild(lbl);

      for (const c of cmds) {
        const btn = document.createElement('button');
        btn.className = 'slash-item';
        btn.type = 'button';
        btn.innerHTML = `<span class="slash-cmd">/${escapeHtml(c.name)}</span><span class="slash-desc">${escapeHtml(c.description || '')}</span>`;
        btn.addEventListener('click', () => {
          el.promptInput.value = `/${c.name} `;
          autoSizeTextarea();
          el.slashMenu.classList.add('hidden');
          el.promptInput.focus();
        });
        el.slashMenu.appendChild(btn);
      }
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

  el.selectKnowledge.addEventListener('change', () => {
    state.ollamaKnowledge = el.selectKnowledge.value || 'auto';
    localStorage.setItem('portal.ollamaKnowledge', state.ollamaKnowledge);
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
  el.btnVram.addEventListener('click', unloadOllamaVram);
  el.btnTtsAuto.addEventListener('click', () => {
    primeTtsAudio();
    state.ttsAutoSpeak = !state.ttsAutoSpeak;
    localStorage.setItem('portal.ttsAuto', state.ttsAutoSpeak ? '1' : '0');
    if (!state.ttsAutoSpeak) stopSpeaking(true);
    syncTtsAutoButton();
    toast(state.ttsAutoSpeak ? 'Auto-speak replies enabled' : 'Auto-speak replies off');
  });
  el.selectVoice.addEventListener('change', () => {
    state.tts.voice = el.selectVoice.value;
    localStorage.setItem('portal.ttsVoice', state.tts.voice);
    toast(`Voice set to ${VOICE_LABELS[state.tts.voice] || state.tts.voice}`);
  });
  el.btnNotify.addEventListener('click', toggleNotifications);
  el.btnExport.addEventListener('click', openExportModal);
  el.btnVoice.addEventListener('click', toggleVoiceDictation);

  el.btnAttach.addEventListener('click', () => el.fileAttach.click());
  el.fileAttach.addEventListener('change', async () => {
    await addImageFiles(el.fileAttach.files);
    el.fileAttach.value = '';
    el.promptInput.focus();
  });

  // Clipboard image paste directly into the composer
  el.promptInput.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgFiles = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length) {
      e.preventDefault();
      await addImageFiles(imgFiles);
    }
  });

  // Drag-and-drop images onto the composer
  el.composerBox.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      el.composerBox.classList.add('drag-over');
    }
  });
  el.composerBox.addEventListener('dragleave', () => {
    el.composerBox.classList.remove('drag-over');
  });
  el.composerBox.addEventListener('drop', async (e) => {
    e.preventDefault();
    el.composerBox.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      await addImageFiles(e.dataTransfer.files);
    }
  });

  // Export & BookStack modal actions
  el.btnExportClose.addEventListener('click', closeExportModal);
  el.btnExportCloseAlt.addEventListener('click', closeExportModal);
  el.btnExportCopy.addEventListener('click', async () => {
    const title = el.exportTitleInput.value.trim() || state.activeTitle || 'Conversation';
    const md = buildConversationMarkdown(title, el.exportIncludeTools.checked);
    try {
      await navigator.clipboard.writeText(md);
      toast('Copied Markdown to clipboard');
    } catch (_) {
      toast('Clipboard copy failed', true);
    }
  });
  el.btnExportDownload.addEventListener('click', () => {
    const title = el.exportTitleInput.value.trim() || state.activeTitle || 'conversation';
    const md = buildConversationMarkdown(title, el.exportIncludeTools.checked);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chat';
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Downloaded ${slug}.md`);
  });
  el.btnExportBookstack.addEventListener('click', saveToBookstack);

  // Lightbox dismissal
  el.modalLightbox.addEventListener('click', () => {
    el.modalLightbox.classList.add('hidden');
    el.lightboxImg.src = '';
  });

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
    if (val.startsWith('/') && !val.includes(' ')) {
      renderSlashMenu(val.slice(1));
    } else {
      el.slashMenu.classList.add('hidden');
    }
  });

  el.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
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
    } else if (e.key === 'Escape') {
      if (!el.modalSysprompt.classList.contains('hidden')) el.modalSysprompt.classList.add('hidden');
      if (!el.modalExport.classList.contains('hidden')) closeExportModal();
      if (!el.modalLightbox.classList.contains('hidden')) el.modalLightbox.classList.add('hidden');
    }
  });

  // Delegated actions inside message stream (code copy, message copy, Ollama retry, image zoom)
  el.messagesInner.addEventListener('click', async (e) => {
    const codeBtn = e.target.closest('.code-copy-btn');
    if (codeBtn) {
      try {
        const code = decodeURIComponent(codeBtn.dataset.copy || '');
        await navigator.clipboard.writeText(code);
        codeBtn.textContent = 'Copied!';
        setTimeout(() => { codeBtn.textContent = 'Copy'; }, 1500);
      } catch (_) {
        toast('Copy failed', true);
      }
      return;
    }

    const speakMsgBtn = e.target.closest('[data-speak-msg]');
    if (speakMsgBtn) {
      const idx = Number(speakMsgBtn.dataset.speakMsg);
      const msg = state.messages[idx];
      if (msg?.content) {
        await speakMessage(msg.content, idx);
      }
      return;
    }

    const copyMsgBtn = e.target.closest('[data-copy-msg]');
    if (copyMsgBtn) {
      const idx = Number(copyMsgBtn.dataset.copyMsg);
      const msg = state.messages[idx];
      if (msg?.content) {
        try {
          await navigator.clipboard.writeText(msg.content);
          copyMsgBtn.textContent = 'Copied!';
          setTimeout(() => { copyMsgBtn.textContent = 'Copy'; }, 1500);
        } catch (_) {
          toast('Copy failed', true);
        }
      }
      return;
    }

    const retryBtn = e.target.closest('[data-retry-ollama]');
    if (retryBtn) {
      await regenerateOllamaReply();
      return;
    }

    const thumb = e.target.closest('.msg-img-thumb');
    if (thumb && thumb.src) {
      el.lightboxImg.src = thumb.src;
      el.modalLightbox.classList.remove('hidden');
    }
  });

  // Register minimal network-only service worker for PWA installability
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (state.ollama.enabled !== false && (!state.ollama.online || !state.ollama.models?.length || !state.ollama.knowledge?.length)) {
      fetchHealth({ force: false });
    }
  });

  // ---------- Bootstrap ----------
  syncNotifyButton();
  syncTtsAutoButton();
  initVoiceDictation();
  (async function init() {
    await fetchHealth();
    connectWs();
    const initialTarget = state.target || getAllTargetIds()[0] || '';
    if (initialTarget) {
      await switchTarget(initialTarget);
    }
  })();
})();
