// Webview controller (vanilla TS, bundled by esbuild). Converted from the legacy main.js and
// migrated section by section into strict modules; do NOT let @ts-nocheck spread to other files.
//
// @ts-nocheck
import { ICON } from './icons';
import { fmtTime, fmtTokens, fmtCompact, fmtUsd, fmtSessionDate, fmtDuration, fmtToolDuration } from './format';
import { send } from './bridge';
import type { RxMessage } from './bridge';
import { $, escapeHtml, showToast } from './dom';
import { renderMarkdown, appendStreamCursor } from './markdown';
import { stripLegacyMarkdown } from '../../src/shared/workReport';
import { renderPdfToPageImages, PDF_MAX_RENDER_PAGES } from './pdfPages';
import { buildReasoningBlock, updateReasoningBlock, settleReasoningBlock, buildToolCard, buildEditDiff, editDiffArgs, toolLabel, activityFor, buildToolGroupRow, GROUPABLE_TOOL_NAMES, toolStateGlyph, createToolHeader, toolDisclosureId } from './ui/tool/ToolCard';
import { createPlan, planDataFromStepText, planDataFromTodos, createResultCard } from './ui/components';
import { createAgentPicker } from './ui/components/AgentPicker';
import { createModelPicker } from './ui/components/ModelPicker';
import { createTodoSheet } from './ui/components/TodoSheet';
import { handleAssistantStart } from './handlers/assistantStart';
import { handleAgentStep } from './handlers/agentStep';
import { handleToolStatus } from './handlers/toolStatus';

(function () {
  let state = { catalog: [], fallback: [], platforms: [] };
  let pendingAttachments = [];
  let busy = false;
  // The session currently shown. Messages for other (background) sessions are ignored —
  // their state lives on the host, which re-sends a session's transcript + live status when
  // we switch to it. This is what keeps several agents running at once without their threads
  // bleeding together in this single webview.
  let viewedSessionId = null;
  // True inside a pop-out window (host injects window.__TIERMUX_POPOUT__): the detach button
  // hides there — you can't detach a detached window; attach happens from the sidebar.
  const IS_POPOUT = !!(window as unknown as { __TIERMUX_POPOUT__?: boolean }).__TIERMUX_POPOUT__;
  /** True once assistantStart has fired for the current turn — see the 'busy' handler. */
  let streaming = false;
  /** Waiting-for-the-provider spinner on the submit button (AI Elements' `submitted` state). */
  const SEND_SPINNER = '<span class="send-spinner" aria-hidden="true"></span>';
  let sessionList = [];
  // Per-session render state. Each open session has its own pane and its own copy of these
  // maps; every inbound message repoints them at the target pane (activatePane) because every
  // render helper below closes over them directly.
  let targets = new Map(); // requestId -> { el, body, tools }
  let userTargets = new Map(); // requestId -> user message element (for the restore bar)
  let startTimes = new Map(); // requestId -> send time, for "Worked for Ns"
  let statusTimers = new Map(); // requestId -> interval id, drives the live "Thinking… Ns" header
  // The .turn wrapping the current user command + its reply. Bounding each turn is what
  // lets the sticky command pin only while you scroll its own answer (see .turn in CSS).
  let currentTurn = null;

  // ---------- markdown ----------
  // renderMarkdown + configureMarked live in ./markdown (strict-checked).
  // (The legacy typeInto() was removed: it had zero callers — dead code carried
  // over from the original main.js.)

  // ---------- icons + formatting helpers ----------
  // ICON and the fmt* helpers live in ./icons and ./format (stateless modules).

  // ---------- layout ----------
  const app = $('#app');
  app.innerHTML = `
    <div class="chat-layout" id="chat-layout">
      <div class="history-dropdown hidden" id="history-dropdown">
        <div class="history-dropdown-header">
          <input type="text" id="history-search" class="history-search" placeholder="Search sessions…" autocomplete="off" />
        </div>
        <div class="history-list" id="history-list"></div>
      </div>
      <div class="session-tabs" id="session-tabs"></div>
      <div class="chat-header">
        <input id="chat-title" class="chat-title" type="text" placeholder="New chat" autocomplete="off" spellcheck="false" />
      </div>
      <div class="thread-wrap">
        <div class="thread" id="thread"></div>
        <button class="scroll-bottom" id="scroll-bottom" type="button" title="Jump to latest" aria-label="Jump to latest">${ICON.arrowDown}</button>
      </div>
      <div class="settings" id="settings"></div>
      <div class="announcements-page" id="announcements-page"></div>
    <div class="composer" id="composer">
      <div class="index-status hidden" id="index-status"></div>
      <div class="new-models-bar hidden" id="new-models-bar"></div>
      <div class="new-models-bar hidden" id="new-providers-bar"></div>
      <div class="new-models-bar hidden" id="plan-progress-bar"></div>
      <div class="changed-bar hidden" id="changed-bar"></div>
      <div class="input-wrap">
        <div class="tasks-pop hidden" id="tasks-pop"></div>
        <div class="chips" id="chips"></div>
        <div id="ac-pop" class="ac-pop hidden"></div>
        <textarea id="input" placeholder="Ask anything about this workspace…" title="Enter to send · Shift+Enter for newline · @ for files · / for commands · /fix /tests /commit"></textarea>
        <div class="input-hints hidden" id="input-hints"><span class="hint-defaults" id="hint-defaults"><span><span class="hint-key">/</span> commands</span><span><span class="hint-key">@</span> files</span><span><span class="hint-key">Shift+Enter</span> newline</span></span><span class="hint-lint hidden" id="hint-lint"></span></div>
        <div class="toolbar">
          <div class="tgroup">
            <div id="agent-picker-slot"></div>
            <div id="model-picker-slot"></div>
            <button class="icon-btn icon-btn-sm" id="btn-attach" aria-label="Add files" data-tooltip="Add files">${ICON.attach}</button>
          </div>
          <span class="toolbar-sep" aria-hidden="true"></span>
          <div class="tgroup right">
            <span id="ctx-chip" class="ctx-chip hidden" title="Context usage of the most recent request"></span>
            <button type="button" id="auto-btn" class="pill toggle-pill icon-only-sm" aria-pressed="false" aria-label="Auto-approve — run commands and apply edits without asking, for an uninterrupted flow. Dangerous commands (rm -rf, force push, sudo…) still ask. Off = review each step." data-tooltip="Auto-approve — run commands and edit files without asking first. Dangerous operations still confirm. Toggle on for an uninterrupted flow.">${ICON.zap}</button>
            <button class="icon-btn icon-btn-sm" id="btn-announcements" aria-label="Tips &amp; announcements" data-tooltip="Tips &amp; announcements">${ICON.info}<span class="an-dot hidden" id="an-dot"></span></button>
            <button class="icon-btn icon-btn-sm hidden" id="btn-tasks" aria-label="Background tasks" data-tooltip="Background tasks — servers and watchers the agent started">${ICON.server}<span class="tasks-badge hidden" id="tasks-badge"></span></button>
            <button class="icon-btn icon-btn-sm hidden" id="btn-detach" aria-label="Detach — keep the agent working in the background" data-tooltip="Detach — the agent keeps working; this view collapses to a status card">${ICON.minimize2}</button>
            <button class="send-btn" id="btn-send" title="Send (Enter)">${ICON.send}</button>
          </div>
        </div>
      </div>
      <div class="footer footer-clickable" id="footer" role="button" tabindex="0" title="Open Usage settings">No usage yet</div>
    </div>
    </div>`;

  const thread = $('#thread'); // scroll container — holds every session's pane at once
  // One `.session-pane` per open session, all mounted at once and only the viewed one shown —
  // a background session keeps streaming into its own DOM instead of being dropped.
  const panes = new Map(); // sessionId -> { id, el, targets, userTargets, startTimes, statusTimers, currentTurn }
  let activeThreadEl = thread; // the pane element render helpers append into; falls back to
                                // `thread` itself before the first pane exists (initial empty state)
  let activePaneObj = null; // the pane object `targets`/`userTargets`/etc are currently bound to

  function createPaneObj(id) {
    // First pane ever created: drop any stray content appended directly to `thread` before
    // panes existed (the initial renderEmpty() welcome screen render at boot).
    if (!panes.size) {
      Array.from(thread.children).forEach((c) => { if (!c.classList.contains('session-pane')) c.remove(); });
    }
    const el = document.createElement('div');
    el.className = 'session-pane hidden';
    el.dataset.sessionId = id;
    thread.appendChild(el);
    // todoState/planState/busy live on the pane: the checklist bar above the composer is one
    // element for the viewed session, so a background session's todos must not overwrite it.
    const p = { id, el, targets: new Map(), userTargets: new Map(), startTimes: new Map(), statusTimers: new Map(), currentTurn: null, todoState: null, planState: null, busy: false, detached: false, _detachTimer: null, bgTasks: [] };
    panes.set(id, p);
    return p;
  }

  /** Point every render helper's module-level state at session `id`'s own pane, creating that
   *  pane (empty) if this is the first message ever seen for it. Returns `{ pane, existed }` so
   *  callers (e.g. switchSession) can tell a brand-new pane from one that's already live. */
  function activatePane(id) {
    const existed = panes.has(id);
    const p = panes.get(id) || createPaneObj(id);
    targets = p.targets;
    userTargets = p.userTargets;
    startTimes = p.startTimes;
    statusTimers = p.statusTimers;
    currentTurn = p.currentTurn;
    activeThreadEl = p.el;
    activePaneObj = p;
    return { pane: p, existed };
  }

  /** `currentTurn` is a plain reference (not a Map), so — unlike targets/userTargets/startTimes/
   *  statusTimers, which mutate the same object activatePane() already pointed at — it needs an
   *  explicit write-back onto the pane after handling a message that may have changed it. */
  function deactivatePane() {
    if (activePaneObj) activePaneObj.currentTurn = currentTurn;
  }

  /** Pure visibility toggle — no DOM rebuild. Everything else (transcript, live tool cards,
   *  in-flight streamed text) already lives in each pane's persistent subtree. */
  function showPane(id) {
    panes.forEach((p) => { if (p.id !== id) p.el.classList.add('hidden'); });
    const p = panes.get(id);
    if (p) p.el.classList.remove('hidden');
  }

  const railEl = null; // replaced by history dropdown
  const historyDropdown = $('#history-dropdown');
  const historySearch = $('#history-search');
  const historyList = $('#history-list');
  const sessionTabsEl = $('#session-tabs');
  const settingsEl = $('#settings');
  const composer = $('#composer');
  // Checklist bar + bottom sheet (replaces the old one-line plan-progress banner): collapsed
  // by default; click opens the full step list above the composer. Fed from 'todos' (agent
  // checklist), 'planProgress' (plan runner), and the Execute click's preparing state.
  const todoSheet = createTodoSheet({
    onResume: () => send({ type: 'resumePlan' }),
    onDismiss: () => { const p = panes.get(viewedSessionId); if (p) { p.todoState = null; p.planState = null; } todoSheet.update(null); },
  });
  $('#plan-progress-bar').replaceWith(todoSheet.root);
  /** Render the checklist bar for the VIEWED session from its own pane state — a plan run if
   *  one is active, else the agent's todos. The 'todos' messages arrive mid-run, so the
   *  terminal state (completed note + dismiss ×) is applied when that pane's busy flips false.
   *  Called on every todos/planProgress/busy message for the viewed session and on switch. */
  function renderAgentTodoBar() {
    const p = panes.get(viewedSessionId);
    if (!p) { todoSheet.update(null); return; }
    if (p.planState) { renderPlanProgress(p.planState); return; }
    if (!p.todoState) { todoSheet.update(null); return; }
    const { title, steps } = p.todoState;
    const allDone = steps.length > 0 && steps.every((s) => s.status === 'done' || s.status === 'failed');
    const finished = !p.busy;
    todoSheet.update({
      title,
      steps,
      running: p.busy,
      finished,
      note: finished && allDone ? `${title} completed (${steps.filter((s) => s.status === 'done').length}/${steps.length})` : undefined,
    });
  }
  const footerEl = $('#footer');
  // Footer summary → Settings ▸ Usage. Opens settings (if closed) and switches
  // tab without reloading/recreating the webview, then scrolls the
  // already-rendered usage card into view.
  function goToUsageSettings() {
    settingsTab = 'usage';
    if (!settingsOpen) {
      settingsOpen = true;
      settingsEl.classList.add('active');
      thread.classList.add('hidden');
      composer.classList.add('hidden');
    }
    renderSettings();
    requestAnimationFrame(() => {
      document.getElementById('usage-data-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  footerEl.addEventListener('click', goToUsageSettings);
  footerEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goToUsageSettings(); }
  });
  const input = $('#input');
  const chipsEl = $('#chips');
  let currentModel = 'auto';
  let currentReasoning = 'off';

  // Agent types (modes) — data for the AgentPicker component. The value rides on every
  // sendMessage; labels/descriptions/caps are presentation for the picker's rich cards.
  const MODES = [
    { value: 'ask', label: 'Ask', icon: ICON.search, desc: 'Read-only Q&A — answers a direct question, or talks through options and trade-offs for an open-ended one. Cannot edit files or run commands.', caps: ['read-only'] },
    { value: 'plan', label: 'Plan', icon: ICON.checkSquare, desc: 'Researches the code by reading and searching it, proposes a plan, then edits only after you approve.', caps: ['research', 'edits after approval'] },
    { value: 'agent', label: 'Agent', icon: ICON.zap, desc: 'Full agent — reads, edits files, runs commands, and tracks a live task list.', caps: ['edits files', 'runs commands', 'task list'] },
  ];
  let currentMode = 'ask';

  // Per-mode composer placeholders (Claude-Code-style: the input hints at what the mode does).
  // NOTE: the `ask` string is duplicated as the textarea's static `placeholder` in the app
  // shell above, because that markup renders before any JS applies a mode — they must stay in
  // sync or the placeholder visibly rewrites itself a beat after load.
  const MODE_PLACEHOLDERS = {
    ask: 'Ask anything about this workspace…',
    plan: 'Describe what to build — I\'ll research and propose a plan…',
    agent: 'Describe a task — I\'ll read, edit files, and run commands to complete it…',
  } as const;

  // Agent + model pickers (ui/components/AgentPicker, ModelPicker): rendering and popover
  // behavior live in the components; the selected values stay HERE because they ride on
  // every sendMessage and on the per-session composer state.
  const agentPicker = createAgentPicker({
    modes: MODES,
    value: currentMode,
    onChange: (v) => setMode(v),
  });
  $('#agent-picker-slot').appendChild(agentPicker.el);
  const modelPicker = createModelPicker({
    value: currentModel,
    reasoning: currentReasoning,
    onChange: (value, label) => setModel(value, label),
    onReasoningChange: (effort) => { currentReasoning = effort; },
  });
  $('#model-picker-slot').appendChild(modelPicker.el);

  function setMode(value) {
    const m = MODES.find((x) => x.value === value) || MODES[0];
    currentMode = m.value;
    agentPicker.setValue(m.value);
    input.placeholder = MODE_PLACEHOLDERS[currentMode as keyof typeof MODE_PLACEHOLDERS] || input.placeholder;
  }

  // Visual-only "executing an approved plan" state on the agent pill — never touches
  // `currentMode` (the user's next-message mode selection is untouched). Keyed by
  // requestId so a stale/mismatched `executing:false` from a different run (or a leftover
  // one from a superseded session view) can't clear an indicator for a still-running plan.
  let executingPlanRequestId = null;
  function setPlanExecuting(requestId, executing) {
    if (executing) {
      executingPlanRequestId = requestId;
      agentPicker.setExecuting(true);
    } else {
      if (executingPlanRequestId !== requestId) return;
      executingPlanRequestId = null;
      agentPicker.setExecuting(false);
    }
  }

  // Auto-approve toggle: when on, the agent runs commands and applies edits without a
  // prompt (dangerous commands still confirm). State is owned by the extension and
  // restored from the config message; this just reflects and flips it.
  const autoBtn = $('#auto-btn');
  let autoApprove = true;
  function renderAutoApprove() {
    autoBtn.classList.toggle('on', autoApprove);
    autoBtn.setAttribute('aria-pressed', String(autoApprove));
  }
  autoBtn.addEventListener('click', () => {
    autoApprove = !autoApprove;
    renderAutoApprove();
    send({ type: 'setAutoApprove', enabled: autoApprove });
  });

  // Chat header: brand + editable session title (rename inline, Enter to save).
  const titleInput = $('#chat-title');
  let lastTitle = '';
  // Cross-turn error dedup: re-sending the same failing query used to stack one identical
  // red notice per attempt. We track the most recent .error-notice and, if a new 'error'
  // message is byte-identical to the previous one within ~5s, replace it with a single
  // "(repeated N×)" indicator instead of stacking a second (and third, and fourth) line.
  let lastErrorNotice: HTMLElement | null = null;
  function commitTitle() {
    const v = (titleInput.value || '').trim();
    if (v && v !== lastTitle) { lastTitle = v; send({ type: 'renameSession', title: v }); }
    else { titleInput.value = lastTitle; }
    titleInput.blur();
  }
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitTitle(); }
    else if (e.key === 'Escape') { titleInput.value = lastTitle; titleInput.blur(); }
  });
  titleInput.addEventListener('blur', commitTitle);

  const PLATFORM_NAMES = {
    google: 'Google', groq: 'Groq', cerebras: 'Cerebras', nvidia: 'NVIDIA', mistral: 'Mistral',
    openrouter: 'OpenRouter', github: 'GitHub Models', cohere: 'Cohere', cloudflare: 'Cloudflare',
    zhipu: 'Zhipu', ollama: 'Ollama', kilo: 'Kilo', pollinations: 'Pollinations', llm7: 'LLM7',
    huggingface: 'HuggingFace', opencode: 'OpenCode', ovh: 'OVH', agnes: 'Agnes', zenmux: 'ZenMux',
    llmgateway: 'LLM Gateway', poolside: 'Poolside',
    custom: 'Custom',
  };

  // Helper to resolve platform display name (including custom endpoints)
  function platformDisplayName(platform, modelId) {
    if (platform === 'custom' && modelId) {
      const epId = modelId.split('::')[0];
      const ep = (state.customEndpoints || []).find((e) => e.id === epId);
      return ep ? ep.name : 'Custom';
    }
    return PLATFORM_NAMES[platform] || platform;
  }

  const acPop = $('#ac-pop');
  // Fallback shown before the host's 'config' message arrives (or if it omits skills).
  // The host is the source of truth once connected: it sends the live skill index
  // (name + one-line description) built from .tiermux/skills/*.md — see ConfigPayload.
  const FALLBACK_SKILL_COMMANDS = [
    { name: 'explain', detail: 'Explain the referenced code' },
    { name: 'fix', detail: 'Find and fix problems' },
    { name: 'tests', detail: 'Write unit tests' },
    { name: 'doc', detail: 'Add documentation/comments' },
  ];
  // Hardcoded in chatViewProvider.ts's handleSend — always available regardless of
  // which skills the workspace defines, so never replaced by state.skills.
  const BUILTIN_SLASH_COMMANDS = [
    { name: 'commit', detail: 'Generate a commit message from staged changes' },
    { name: 'grep', detail: 'Search file contents across the workspace' },
    { name: 'tasks', detail: 'List background tasks; /tasks stop <id> or stop-all' },
  ];
  function getSlashCommands() {
    const dynamic = (state.skills && state.skills.length) ? state.skills : FALLBACK_SKILL_COMMANDS;
    return [...BUILTIN_SLASH_COMMANDS, ...dynamic];
  }
  // Autocomplete state.
  let acMode = null;       // 'slash' | 'mention' | null
  let acStart = -1;        // index of the trigger char in the textarea
  let acItems = [];        // current suggestion list
  let acIndex = 0;         // highlighted index
  let acQueryId = 0;       // latest mention query id (to ignore stale results)
  let acDebounce;

  // ── Stick-to-bottom ── follow the tail only while the reader is already at it, otherwise offer
  // a button back. NEAR_BOTTOM_PX is the slack so a stray pixel of overscroll does not detach.
  const NEAR_BOTTOM_PX = 48;
  const atBottom = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight <= NEAR_BOTTOM_PX;
  /** True while the reader has scrolled away; the tail stops following and the button shows. */
  let detachedFromBottom = false;

  // ── Sources ── webSearch results have a stable shape (`[1] Title` + indented `URL:`), parsed
  // here into a collapsible "Used N sources" row so a web-built answer cites something.
  function parseSearchSources(detail) {
    const out = [];
    const lines = String(detail || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].match(/^\s*\[(\d+)\]\s+(.*\S)\s*$/);
      if (!t) continue;
      const u = (lines[i + 1] || '').match(/^\s*URL:\s*(\S+)\s*$/);
      if (u) out.push({ title: t[2], url: u[1] });
    }
    return out;
  }

  /** Append/merge the turn's source chips. Deduped by URL — the same page often comes back
   *  from more than one search in a turn. */
  function addSources(turnEl, sources) {
    if (!turnEl || !sources.length) return;
    let box = turnEl.querySelector('.tm-sources');
    if (!box) {
      box = document.createElement('div');
      box.className = 'tm-sources';
      box.innerHTML = '<button type="button" class="tm-sources-trigger"></button><div class="tm-sources-list"></div>';
      box.querySelector('.tm-sources-trigger').addEventListener('click', () => box.classList.toggle('open'));
      turnEl.appendChild(box);
    }
    const list = box.querySelector('.tm-sources-list');
    const seen = new Set(Array.from(list.querySelectorAll('a')).map((a) => a.getAttribute('href')));
    for (const src of sources) {
      if (seen.has(src.url)) continue;
      seen.add(src.url);
      const a = document.createElement('a');
      a.className = 'tm-source';
      a.href = src.url;
      a.title = src.url;
      let host = src.url;
      try { host = new URL(src.url).hostname.replace(/^www\./, ''); } catch { /* keep the raw url */ }
      a.innerHTML = `<span class="tm-source-host"></span><span class="tm-source-title"></span>`;
      a.querySelector('.tm-source-host').textContent = host;
      a.querySelector('.tm-source-title').textContent = src.title;
      list.appendChild(a);
    }
    const n = list.children.length;
    box.querySelector('.tm-sources-trigger').textContent = `Used ${n} source${n === 1 ? '' : 's'}`;
  }

  function syncScrollButton() {
    const btn = $('#scroll-bottom');
    if (btn) btn.classList.toggle('visible', detachedFromBottom);
  }

  thread.addEventListener('scroll', () => {
    const next = !atBottom();
    if (next === detachedFromBottom) return;
    detachedFromBottom = next;
    syncScrollButton();
  }, { passive: true });

  /** Jump back to the tail and re-attach — the scroll-button action, and what a fresh user
   *  turn does (sending a message is an explicit "I am following along again"). */
  function stickToBottom(smooth?: boolean) {
    detachedFromBottom = false;
    syncScrollButton();
    thread.scrollTo({ top: thread.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }

  function scrollDown() {
    // Guard against a background pane's update yanking the viewed pane's scroll position.
    // Only matters for work that outlives the synchronous message-handling tick that activated
    // a pane (rAF-throttled streaming text, mainly) — everything else runs while activePaneObj
    // still correctly points at the session the caller is rendering for.
    if (activePaneObj && viewedSessionId && activePaneObj.id !== viewedSessionId) return;
    // The reader is in charge: while detached, new content lands below without moving the view.
    if (detachedFromBottom) { syncScrollButton(); return; }
    thread.scrollTop = thread.scrollHeight;
  }

  // showToast lives in ./dom (stateless, strict-checked).

  // ---------- session history dropdown ----------
  const STATUS_DOT = { idle: '●', queued: '⏳', running: '⟳', needsApproval: '!', finished: '✓' };
  /** RECENT-row glyphs. Same statuses as STATUS_DOT, but every state is a static marker:
   *  this list has no spinner, and `⟳` sitting still looks like a stuck reload control. */
  const RECENT_DOT = { idle: '\u25cf', queued: '\u25cf', running: '\u25cf', needsApproval: '!', finished: '\u2713' };
  const STATUS_TITLE = {
    idle: 'Idle', queued: 'Queued', running: 'Running',
    needsApproval: 'Needs your approval', finished: 'Finished',
  };

  /** Status indicator for a session tab/history row. `running` gets the real bordered ring
   *  spinner (`.tm-spinner-ring`, already used elsewhere for loading state) instead of the
   *  `⟳` glyph — CSS-rotating a reload-arrow character reads as a stuck/broken reload button,
   *  not a loading spinner. Every other status keeps its static glyph. */
  function statusDotEl(className, status) {
    const el = document.createElement('span');
    if (status === 'running') {
      el.className = className + ' tm-spinner-ring';
    } else {
      el.className = className;
      el.textContent = STATUS_DOT[status || 'idle'] || '●';
    }
    return el;
  }

  let historyOpen = false;
  let historyQuery = '';
  // Tracks which history session row is expanded. Declared explicitly because
  // the original sloppy-mode JS assigned it without `let` (a silent global);
  // the bundled output runs in strict mode (it's an ES module), where that
  // would throw ReferenceError and kill the history dropdown.
  let expandedHistoryId = null;

  function toggleHistory(force) {
    historyOpen = typeof force === 'boolean' ? force : !historyOpen;
    if (historyOpen) {
      historyDropdown.classList.remove('hidden');
      historySearch.value = '';
      historyQuery = '';
      expandedHistoryId = null;
      renderTabs();
      historySearch.focus();
    } else {
      expandedHistoryId = null;
      historyDropdown.classList.add('hidden');
    }
  }

  historySearch.addEventListener('input', () => {
    historyQuery = historySearch.value.toLowerCase();
    renderTabs();
  });
  historySearch.addEventListener('click', (e) => e.stopPropagation());
  historyDropdown.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', (e) => {
    if (historyOpen && !historyDropdown.contains(e.target)) toggleHistory(false);
  });

  // Delegated handler — one listener, survives every renderTabs() re-render.
  historyList.addEventListener('click', (e) => {
    const target = e.target;
    // Delete button — must check before row so click on trash doesn't also switch session
    const delEl = target.closest('[data-delete-id]');
    if (delEl) {
      e.stopPropagation();
      const sid = delEl.dataset.deleteId;
      if (sid) {
        // Optimistic removal — don't wait for backend sessionList refresh
        const row = delEl.closest('[data-session-id]');
        if (row) row.remove();
        sessionList = sessionList.filter(s => s.id !== sid);
        if (!historyList.querySelector('.history-item')) {
          const empty = document.createElement('div');
          empty.className = 'history-empty';
          empty.textContent = 'No sessions yet';
          historyList.appendChild(empty);
        }
        send({ type: 'deleteSessionById', sessionId: sid });
      }
      return;
    }
    // Row click → switch session and close
    const row = target.closest('[data-session-id]');
    if (row) {
      const sid = row.dataset.sessionId;
      if (sid && sid !== viewedSessionId) send({ type: 'switchSession', sessionId: sid });
      toggleHistory(false);
    }
  });

  function renderTabs() {
    if (!historyOpen) return;
    historyList.innerHTML = '';
    const filtered = historyQuery
      ? sessionList.filter(s => (s.title || '').toLowerCase().includes(historyQuery))
      : sessionList;
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = historyQuery ? 'No matching sessions' : 'No sessions yet';
      historyList.appendChild(empty);
      return;
    }
    filtered.forEach((s) => {
      const item = document.createElement('div');
      item.className = 'history-item' + (s.id === viewedSessionId ? ' active' : '') + (' status-' + (s.status || 'idle'));
      item.dataset.sessionId = s.id;
      item.setAttribute('role', 'button');
      item.tabIndex = 0;
      const left = document.createElement('div');
      left.className = 'history-item-left';
      const dot = statusDotEl('history-dot', s.status);
      dot.title = STATUS_TITLE[s.status || 'idle'] || '';
      const lbl = document.createElement('span');
      lbl.className = 'history-label';
      lbl.textContent = s.title || 'New session';
      left.appendChild(dot);
      left.appendChild(lbl);
      // Live "what's it doing" badge — only meaningful while the session actually has a run
      // going (host clears `activity` once status leaves running/queued); the topic title
      // above never changes because of it.
      if (s.activity && (s.status === 'running' || s.status === 'queued')) {
        const act = document.createElement('span');
        act.className = 'history-activity';
        act.textContent = s.activity;
        left.appendChild(act);
      }
      const ts = document.createElement('span');
      ts.className = 'history-ts';
      ts.textContent = fmtSessionDate(s.updatedAt || s.createdAt);
      const delBtn = document.createElement('span');
      delBtn.className = 'history-delete-btn';
      delBtn.title = 'Delete session';
      delBtn.setAttribute('role', 'button');
      delBtn.dataset.deleteId = s.id;
      delBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M6 2h4v1H6V2zm-2 2v9a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4H4zm2 2h1v5H6V6zm3 0h1v5H9V6zM1 3h14v1H1V3z"/></svg>';
      item.appendChild(left);
      item.appendChild(ts);
      item.appendChild(delBtn);
      historyList.appendChild(item);
    });
  }

  // Session tab strip = the working set, not history: a session becomes a tab when visited this
  // run; closing a tab drops it from the set without deleting the session.
  let openTabIds = [];

  function renderSessionTabs() {
    sessionTabsEl.innerHTML = '';
    // Order is "when you opened it this run", not recency — a strip that reorders itself
    // under you as background sessions update would be disorienting to click on.
    const tabs = openTabIds.map((id) => sessionList.find((s) => s.id === id)).filter(Boolean);
    if (tabs.length < 2) { sessionTabsEl.classList.add('hidden'); return; }
    sessionTabsEl.classList.remove('hidden');
    tabs.forEach((s) => {
      const tab = document.createElement('div');
      tab.className = 'session-tab' + (s.id === viewedSessionId ? ' active' : '') + (' status-' + (s.status || 'idle'));
      tab.dataset.sessionId = s.id;
      tab.title = s.title || 'New session';
      const dot = statusDotEl('session-tab-dot', s.status);
      const lbl = document.createElement('span');
      lbl.className = 'session-tab-label';
      lbl.textContent = s.title || 'New chat';
      const close = document.createElement('span');
      close.className = 'session-tab-close';
      close.setAttribute('role', 'button');
      close.title = 'Close tab';
      close.dataset.closeId = s.id;
      close.textContent = '×';
      tab.append(dot, lbl, close);
      sessionTabsEl.appendChild(tab);
    });
    const add = document.createElement('div');
    add.className = 'session-tab-add';
    add.setAttribute('role', 'button');
    add.title = 'New chat';
    add.textContent = '+';
    sessionTabsEl.appendChild(add);
  }

  /** Remove `id` from the open-tab working set (does not touch the session itself). If it was
   *  the active tab, hands the view to a neighboring open tab so closing never leaves you on
   *  a tab that's no longer in the strip. */
  function closeTab(id) {
    const i = openTabIds.indexOf(id);
    if (i < 0) return;
    openTabIds.splice(i, 1);
    if (id === viewedSessionId && openTabIds.length) {
      const next = openTabIds[Math.min(i, openTabIds.length - 1)];
      send({ type: 'switchSession', sessionId: next });
    }
    renderSessionTabs();
  }

  sessionTabsEl.addEventListener('click', (e) => {
    const closeEl = e.target.closest('[data-close-id]');
    if (closeEl) { closeTab(closeEl.dataset.closeId); return; }
    if (e.target.closest('.session-tab-add')) { send({ type: 'newChat' }); return; }
    const tabEl = e.target.closest('[data-session-id]');
    if (tabEl) {
      const sid = tabEl.dataset.sessionId;
      if (sid && sid !== viewedSessionId) send({ type: 'switchSession', sessionId: sid });
    }
  });
  // The strip only scrolls horizontally, but most mice/trackpads emit vertical wheel
  // deltas by default — redirect those into horizontal scroll so wheeling over the tabs
  // works without needing Shift held down.
  sessionTabsEl.addEventListener('wheel', (e) => {
    if (sessionTabsEl.scrollWidth <= sessionTabsEl.clientWidth) return;
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return; // already a horizontal gesture
    e.preventDefault();
    sessionTabsEl.scrollLeft += e.deltaY;
  }, { passive: false });

  // ---------- empty / welcome state ----------
  function clearEmpty() {
    // The ticker is permanent (user request 2026-08-31: "keep it forever slide show
    // always") — losing the welcome screen just re-homes it into the composer strip.
    const e = activeThreadEl.querySelector('.empty');
    if (e) { e.remove(); refreshTipsStrip(); }
  }
  function renderEmpty() {
    if (activeThreadEl.querySelector('.msg')) return;
    clearEmpty();
    const el = document.createElement('div');
    el.className = 'empty';

    // Compact rows, not cards: a session is a title + a timestamp, so it fits on one line
    // and eight of them fit where five cards used to.
    const recents = sessionList.filter(s => s.id !== viewedSessionId).slice(0, 8);
    const recentHtml = recents.length ? `
      <div class="empty-recents">
        <div class="empty-recents-header">
          <div class="empty-eyebrow">Recent</div>
          <button class="empty-view-all" id="empty-view-all-btn">View all ›</button>
        </div>
        <div class="empty-recent-list">
          ${recents.map(s => `
            <button class="empty-recent-row status-${escapeHtml(s.status || 'idle')}" data-id="${s.id}" title="${escapeHtml(s.title || 'Untitled')}">
              <span class="empty-row-dot" title="${escapeHtml(STATUS_TITLE[s.status || 'idle'] || '')}">${escapeHtml(RECENT_DOT[s.status || 'idle'] || '\u25cf')}</span>
              <span class="empty-row-title">${escapeHtml(s.title || 'Untitled')}</span>
              <span class="empty-row-date">${escapeHtml(fmtTs(s.updatedAt || s.ts))}</span>
              <span class="empty-row-delete" data-delete-id="${s.id}" role="button" title="Delete session">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M6 2h4v1H6V2zm-2 2v9a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4H4zm2 2h1v5H6V6zm3 0h1v5H9V6zM1 3h14v1H1V3z"/></svg>
              </span>
            </button>`).join('')}
        </div>
      </div>` : '';

    const logoHtml = window.__LOGO_URI__
      // alt="" on purpose: the wordmark right next to it already names the product, so the
      // mark is decorative — a real alt here renders/announces "TierMux" twice in a row.
      ? `<img class="empty-logo-img" src="${window.__LOGO_URI__}" alt="" onerror="this.style.display='none'" />`
      : `<div class="empty-logo">${ICON.zap}</div>`;

    // Counted from the real config, never guessed; at zero it becomes the way out, since a fresh
    // install with no key would otherwise fail on first send with no hint why.
    const disabled = new Set(state.disabledProviders || []);
    const ready = (state.fallback || []).filter((e) => e.enabled && !disabled.has(e.platform)).length;
    const knowsConfig = Array.isArray(state.platforms) && state.platforms.length > 0;
    const statusHtml = !knowsConfig ? '' : ready > 0
      ? `<button class="empty-status" id="empty-status-btn" title="Open provider settings">
           <span class="empty-status-dot ok"></span>
           <span class="empty-status-text"><b>${ready}</b> model${ready === 1 ? '' : 's'} ready · routing on Auto</span>
           <span class="empty-status-chev">›</span>
         </button>`
      : `<button class="empty-status warn" id="empty-status-btn" title="Open provider settings">
           <span class="empty-status-dot warn"></span>
           <span class="empty-status-text">No models enabled yet — add a provider key to start</span>
           <span class="empty-status-chev">›</span>
         </button>`;

    el.innerHTML = `
      <div class="empty-hero">
        <div class="empty-brand">${logoHtml}<span class="empty-brand-name">${escapeHtml(window.__PRODUCT_NAME__ || 'TierMux')}</span></div>
        <div class="empty-heading">Stack free. Route smart. Ship faster.</div>
      </div>
      <div class="empty-tips-slot" id="empty-tips-slot"></div>
      ${statusHtml}
      ${recentHtml}`;

    const statusBtn = el.querySelector('#empty-status-btn');
    if (statusBtn) statusBtn.addEventListener('click', () => { settingsTab = 'providers'; toggleSettings(); });
    el.querySelectorAll('.empty-recent-row').forEach(row => {
      row.addEventListener('click', (e) => {
        // Delete beats open — a click on the hover trash must not also switch session
        // (same contract as the history dropdown's delegated [data-delete-id] handler).
        const del = (e.target as HTMLElement).closest('[data-delete-id]');
        if (del) {
          e.stopPropagation();
          const sid = del.getAttribute('data-delete-id');
          if (sid) {
            // Optimistic removal — don't wait for the backend sessionList refresh.
            row.remove();
            sessionList = sessionList.filter(x => x.id !== sid);
            // Last row gone → drop the whole Recent block, header included.
            const listEl = row.closest('.empty-recent-list');
            if (listEl && !listEl.querySelector('.empty-recent-row')) {
              listEl.closest('.empty-recents')?.remove();
            }
            send({ type: 'deleteSessionById', sessionId: sid });
          }
          return;
        }
        send({ type: 'switchSession', sessionId: row.dataset.id });
      });
    });
    const viewAllBtn = el.querySelector('#empty-view-all-btn');
    if (viewAllBtn) viewAllBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleHistory(true); });
    activeThreadEl.appendChild(el);
    refreshTipsStrip(); // re-home the ticker into the welcome slot, above RECENT
  }

  /** Tips ticker — one announcement headline at a time, cycling every few seconds, shown
   *  ONLY on the welcome screen (above RECENT). No composer placement (2026-08-31): tips
   *  must not appear above the input box during chats. Read tips keep cycling, and only a
   *  genuinely empty feed hides it. Clicking anywhere on it opens the full Tips page. */
  let tipsTickerTimer = null;
  let tipsTickerIndex = 0;
  function stopTipsTicker() {
    if (tipsTickerTimer) { clearInterval(tipsTickerTimer); tipsTickerTimer = null; }
  }

  function refreshTipsStrip() {
    const slot = document.getElementById('empty-tips-slot');
    stopTipsTicker();
    if (!slot) return;
    const list = announcementsCache;
    // Only a genuinely empty feed hides it — read tips keep cycling here.
    if (!list.length) { slot.innerHTML = ''; return; }

    slot.innerHTML = `
      <button class="empty-tips" id="empty-tips-btn" type="button" aria-label="Open Tips &amp; Announcements">
        <span class="empty-tips-badge">${ICON.spark}<span class="empty-tips-badge-text">TIP</span></span>
        <span class="empty-tips-track"><span class="empty-tips-slide" id="empty-tips-slide"></span></span>
        <span class="empty-tips-new hidden" id="empty-tips-new"></span>
        <span class="empty-tips-go">›</span>
      </button>`;
    const btn = slot.querySelector('#empty-tips-btn');
    btn.addEventListener('click', () => toggleAnnouncements(true));

    const slide = slot.querySelector('#empty-tips-slide');
    const badge = slot.querySelector('#empty-tips-new');
    if (announcementsUnseen > 0) {
      badge.textContent = announcementsUnseen === 1 ? 'New' : `${announcementsUnseen} new`;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    if (tipsTickerIndex >= list.length) tipsTickerIndex = 0;
    const show = (i) => {
      tipsTickerIndex = i % list.length;
      const it = list[tipsTickerIndex];
      slide.classList.remove('in');
      // Re-trigger the slide-in animation: read offsetWidth to force a reflow.
      void slide.offsetWidth;
      slide.textContent = it.title || 'Untitled';
      slide.classList.add('in');
    };
    show(tipsTickerIndex);
    // Don't burn cycles (or skip ahead) while the panel is in a hidden tab.
    if (list.length > 1) tipsTickerTimer = setInterval(() => { if (!document.hidden) show(tipsTickerIndex + 1); }, 5000);
  }

  function fmtTs(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    const diffMs = now - d, diffDays = Math.floor(diffMs / 86400000);
    // Sessions started in one sitting all carry the same clock time, so a column of
    // "02:58 PM" said nothing about which was last. Inside the hour, say how long ago.
    if (diffMs < 60000) return 'just now';
    if (diffMs < 3600000) return `${Math.floor(diffMs / 60000)}m ago`;
    if (diffDays === 0) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (diffDays === 1) return 'Yesterday';
    if (diffDays < 7) return d.toLocaleDateString([], { weekday: 'short' });
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  // ---------- send ----------
  function newId() { return 'r' + Date.now() + Math.random().toString(36).slice(2, 6); }

  // ---- custom hover tooltip ----
  // Some webview hosts (e.g. Antigravity/Electron variants) don't render the native
  // `title` tooltip. Show our own from the element's title, and strip the native
  // attribute while hovering so the two can't double up on hosts that DO render it.
  let _hoverTip: HTMLElement | null = null;
  function hoverTipEl() {
    if (!_hoverTip) { _hoverTip = document.createElement('div'); _hoverTip.className = 'hover-tip'; document.body.appendChild(_hoverTip); }
    return _hoverTip;
  }
  function showHoverTip(target) {
    const native = target.getAttribute('title');
    if (native) { target.dataset.tip = native; target.removeAttribute('title'); }
    const text = target.dataset.tip;
    if (!text) return;
    const tip = hoverTipEl();
    tip.textContent = text;
    tip.style.left = '-9999px'; tip.style.top = '0px'; // place off-screen to measure
    tip.classList.add('show');
    const r = target.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const left = Math.max(6, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - 6));
    let top = r.top - th - 6;            // prefer above
    if (top < 6) top = r.bottom + 6;     // flip below if no room
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  }
  function hideHoverTip(target) {
    if (_hoverTip) _hoverTip.classList.remove('show');
    if (target && target.dataset && target.dataset.tip && !target.getAttribute('title')) {
      target.setAttribute('title', target.dataset.tip); // restore for accessibility
    }
  }
  function bindHoverTip(el) {
    el.addEventListener('mouseenter', () => showHoverTip(el));
    el.addEventListener('mouseleave', () => hideHoverTip(el));
  }

  function iconBtn(icon, title, onClick) {
    const b = document.createElement('button');
    b.className = 'm-ic'; b.title = title; b.innerHTML = icon;
    b.addEventListener('click', onClick);
    bindHoverTip(b);
    return b;
  }
  // "Served this turn" — ONE compact chip on a reply footer (replaces the old "+N" badge
  // and the (?) "Why this model?" icon). Click toggles a small popover: which models wrote
  // tokens this turn, a one-line "how it was chosen", with the scoring behind a collapsed
  // disclosure. Only present when the turn was smart-routed (rationale present).
  let openRationalePop: HTMLElement | null = null;
  function closeRationalePop() {
    if (openRationalePop) { openRationalePop.remove(); openRationalePop = null; }
    document.removeEventListener('keydown', onRationaleKey, true);
    document.removeEventListener('mousedown', onRationaleOutside, true);
  }
  function onRationaleKey(e) { if (e.key === 'Escape') closeRationalePop(); }
  function onRationaleOutside(e) {
    if (openRationalePop && !openRationalePop.contains(e.target) && !e.target.closest?.('.served-chip')) closeRationalePop();
  }
  /** Score/Cap/Run/Conf for one candidate as a hover tooltip — the numbers describe the model,
   *  not the decision (the picker orders by pin → task table → rank), so they belong one level
   *  down, on hover, not on every row: a 10-candidate turn stays 10 lines. */
  function rationaleMetricsTitle(e) {
    return `Score ${e.score.toFixed(2)} · Cap ${e.capability.toFixed(2)} · Run ×${e.runtime.toFixed(2)} · Conf ${Math.round(e.confidence * 100)}%\n${e.reason}`;
  }
  // One popover tells the whole turn story: "Served this turn" (who wrote tokens, how many,
  // which pass), a one-line "how it was chosen", and — collapsed by default so a 10-candidate
  // turn never spills — the scored "Other candidates". `answered` is absent on transcripts
  // persisted before it existed; those fall back to the flat candidate list shown OPEN, so an
  // old session still gets an explanation instead of an empty popover.
  function showRationalePopover(anchor, data) {
    if (openRationalePop) { closeRationalePop(); return; } // toggle off
    const pop = document.createElement('div');
    pop.className = 'rationale-pop';
    const answered = (data.answered || []).filter((a) => a && a.model);
    const answeredNames = new Set(answered.map((a) => a.model));
    const byName = new Map((data.entries || []).map((e) => [e.model, e]));

    const head = document.createElement('div');
    head.className = 'rationale-pop-head';
    const title = document.createElement('span');
    // The turn is not always one model — the head names the SECTION, and the first row below
    // is the serving model, so naming one model here said the same thing twice.
    title.textContent = answered.length ? 'Served this turn' : 'Why this pick';
    head.appendChild(title);
    const headRight = document.createElement('span');
    headRight.className = 'rationale-pop-head-right';
    if (data.taskKind) {
      const meta = document.createElement('span');
      meta.className = 'rationale-pop-meta';
      meta.textContent = data.taskKind;
      headRight.appendChild(meta);
    }
    // Explicit close — alongside Escape and outside-click, a visible X so the popover
    // never feels stuck open.
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button'; closeBtn.className = 'rationale-pop-x';
    closeBtn.title = 'Close'; closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.innerHTML = ICON.x;
    closeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); closeRationalePop(); });
    headRight.appendChild(closeBtn);
    head.appendChild(headRight);
    pop.appendChild(head);

    const section = (label, right) => {
      const h = document.createElement('div');
      h.className = 'rationale-sec-head';
      const l = document.createElement('span'); l.textContent = label; h.appendChild(l);
      if (right) { const r = document.createElement('span'); r.className = 'rationale-sec-right'; r.textContent = right; h.appendChild(r); }
      return h;
    };

    if (answered.length) {
      const total = answered.reduce((n, a) => n + a.inputTokens + a.outputTokens, 0);
      const sec = document.createElement('div');
      sec.className = 'rationale-sec';
      sec.appendChild(section('Answered this turn', `${answered.length} · ${fmtTokens(total)} tok`));
      answered.forEach((a, i) => {
        const row = document.createElement('div');
        row.className = 'rationale-ans';
        const e = byName.get(a.model);
        if (e) { row.title = rationaleMetricsTitle(e); bindHoverTip(row); }
        // One line per model — name, in/out tokens, pass. No share bar: a 3-model turn is
        // 3 short lines, and the token counts already say who carried the turn.
        row.innerHTML =
          `<span class="ra-no">${i + 1}</span>` +
          `<span class="ra-name">${escapeHtml(a.model)}</span>` +
          `<span class="ra-tok">${a.inputTokens || a.outputTokens ? `${escapeHtml(fmtTokens(a.inputTokens))} in · ${escapeHtml(fmtTokens(a.outputTokens))} out` : 'tokens not reported'}</span>` +
          `<span class="ra-role">${a.pass > 1 ? 'continuation' : 'first pass'}</span>`;
        sec.appendChild(row);
      });
      pop.appendChild(sec);
      // One muted line explaining HOW the pick was made (mirrors the picker's own label
      // stripping in rationaleForServed): "Auto · task table (coding)" reads actionably,
      // "pinned by you" says the user set it. Everything below the line is depth.
      const why = whyLine(data);
      if (why) {
        const w = document.createElement('div');
        w.className = 'rationale-why';
        w.textContent = why;
        pop.appendChild(w);
      }
    }

    // "Other candidates" are keyless fallbacks only: free, zero-setup models that could
    // actually join this turn. Keyed models, cooldowns and rate-limit skips are the picker's
    // internal churn — listing them all turned the popover into a wall of models. Legacy
    // rationales lack the keyless flag, so those keep the full list rather than open empty.
    const keylessKnown = (data.entries || []).every((e) => typeof e.keyless === 'boolean');
    let rest = (data.entries || []).filter((e) => !answeredNames.has(e.model));
    if (answered.length && keylessKnown) rest = rest.filter((e) => e.keyless === true);
    const restTotal = rest.length;
    if (rest.length) {
      const sec = document.createElement('div');
      sec.className = 'rationale-sec' + (answered.length ? ' recede' : '');
      sec.appendChild(section(answered.length ? 'Other candidates' : 'Candidates',
        answered.length ? `keyless · ${restTotal}` : `${restTotal} of ${(data.entries || []).length}`));
      // Cap stays tight even for keyless tails — the count in the header is the truth.
      const EXTRA_CAP = 6;
      const shown = rest.slice(0, EXTRA_CAP);
      for (const e of shown) {
        const row = document.createElement('div');
        row.className = 'rationale-skip' + (e.selected ? ' selected' : '');
        row.title = rationaleMetricsTitle(e); bindHoverTip(row);
        // ✗ = dialled and failed; · = never dialled. The picker's "failover #N" means "Nth in line
        // had the first failed" — it never ran, so say that, not a word that sounds like it did.
        const failed = /failed over/i.test(e.reason || '');
        const why = e.skip
          ? e.skip
          : failed ? 'tried, failed over'
          : /failover #\d+/i.test(e.reason || '') ? 'next in line, not needed'
          : (e.reason || '').replace(/^.*?— /, '');
        row.innerHTML =
          `<span class="rs-g ${failed ? 'no' : e.selected ? 'ok' : 'dim'}">${failed ? '✗' : e.selected ? '✓' : '·'}</span>` +
          `<span class="rs-name">${escapeHtml(e.model)}</span>` +
          `<span class="rs-why">${escapeHtml(why)}</span>`;
        sec.appendChild(row);
      }
      if (restTotal > EXTRA_CAP) {
        const more = document.createElement('div');
        more.className = 'rationale-more';
        more.textContent = `+ ${restTotal - EXTRA_CAP} more keyless fallbacks in line`;
        sec.appendChild(more);
      }
      if (answered.length) {
        // Depth is opt-in: "Served this turn" + the why-line already answer the question, so
        // the scored candidates fold behind a disclosure instead of dominating the popover.
        const det = document.createElement('details');
        det.className = 'rationale-details';
        const sum = document.createElement('summary');
        sum.textContent = 'Scoring & other candidates';
        det.appendChild(sum);
        det.appendChild(sec);
        pop.appendChild(det);
      } else {
        pop.appendChild(sec);
      }
    }
    document.body.appendChild(pop);
    openRationalePop = pop;
    // Position: prefer above the chip, flip below if there's no room; clamp to viewport.
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = Math.max(6, Math.min(r.left + r.width / 2 - pw / 2, window.innerWidth - pw - 6));
    let top = r.top - ph - 6;
    if (top < 6) top = r.bottom + 6;
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    requestAnimationFrame(() => pop.classList.add('show'));
    document.addEventListener('keydown', onRationaleKey, true);
    document.addEventListener('mousedown', onRationaleOutside, true);
  }
  // One-line "how it was chosen" for the popover — the picker's label minus the
  // "— serves this turn" suffix (the same strip rationaleForServed applies), prefixed
  // with "Auto · " unless the user pinned the model.
  function whyLine(data) {
    if (!data || !data.entries || !data.entries.length) return null;
    // entries[0] is chain[0] — who was tried FIRST, not who served. A failover leaves entries in
    // their original chain order (rationaleForServed relabels in place, never reorders), so on a
    // failed-over turn entries[0] describes the wrong model. `picked` is the one fact that always
    // names who actually served — match it back to its row, falling back to entries[0] only when
    // there's no failover to correct (picked absent, or an older rationale shape).
    const first = (data.picked && data.entries.find((e) => e.model === data.picked)) || data.entries[0];
    let why = (first.reason || '').replace(/\s*—\s*(serves this turn|served this turn|failover #\d+|tried first, failed over)$/i, '').trim();
    if (why && !/pinned/i.test(why)) why = `Auto · ${why}`;
    return why || null;
  }
  // One "served by" chip per reply footer — replaces the old "+N" badge AND the (?)
  // "Why this model?" icon as the single model affordance. Styled like the composer's
  // model pill (quiet chrome, border only on hover). The leading glyph answers "how was
  // it chosen" in one glance: sparkle = smart Auto pick, chip = pinned by you. Label =
  // the PRIMARY serving model (first to write tokens), extras folded into a "+N" count
  // inside the same pill. Click opens showRationalePopover anchored on the chip.
  function makeServedChip(modelText, rationale) {
    const text = modelText || '';
    const sep = text.indexOf('  ·  ');
    const namePart = sep >= 0 ? text.slice(0, sep) : text;
    const answered = ((rationale && rationale.answered) || []).filter((a) => a && (a.inputTokens || a.outputTokens));
    const extra = answered.length - 1;
    const pinned = !!(rationale && rationale.entries && rationale.entries[0] && /pinned/i.test(rationale.entries[0].reason || ''));
    // `picked` names who ACTUALLY served (settleRationale re-points it after failover); prefer
    // it over answered[0]/entries[0], which are "first to write a token" and "tried first" —
    // both wrong once a failover happened (live repro: footer showed the failed chain[0] while
    // the popover's own ✓ correctly named the model that served).
    const primary = (rationale && rationale.picked)
      || (answered.length ? answered[0].model
        : rationale && rationale.entries && rationale.entries.length ? rationale.entries[0].model : namePart);
    const chip = document.createElement('button');
    chip.type = 'button'; chip.className = 'served-chip';
    const glyph = document.createElement('span'); glyph.className = 'served-chip-icon';
    glyph.innerHTML = pinned ? ICON.chip : ICON.sparkle;
    chip.appendChild(glyph);
    const name = document.createElement('span'); name.className = 'served-chip-name'; name.textContent = primary;
    chip.appendChild(name);
    if (extra > 0) {
      const count = document.createElement('span'); count.className = 'served-chip-count'; count.textContent = `+${extra}`;
      chip.appendChild(count);
    }
    chip.title = extra > 0 ? `${answered.length} models served this turn — click for details` : 'Model that served this turn — click for details';
    chip._rationale = rationale;
    chip.addEventListener('click', (ev) => { ev.stopPropagation(); showRationalePopover(ev.currentTarget, chip._rationale); });
    return chip;
  }
  // A late-arriving selectionRationale relabels the chip in place (label, folded +N and
  // click data are all driven off _rationale) without rebuilding the footer.
  function refreshServedChip(chip, rationale) {
    if (!chip || !rationale) return;
    const answered = (rationale.answered || []).filter((a) => a && (a.inputTokens || a.outputTokens));
    const extra = answered.length - 1;
    const nameEl = chip.querySelector('.served-chip-name');
    // See makeServedChip: `picked` (who actually served) outranks answered[0]/entries[0].
    const primary = rationale.picked
      || (answered.length ? answered[0].model
        : rationale.entries && rationale.entries.length ? rationale.entries[0].model : null);
    if (primary && nameEl) nameEl.textContent = primary;
    let countEl = chip.querySelector('.served-chip-count');
    if (extra > 0) {
      if (!countEl) { countEl = document.createElement('span'); countEl.className = 'served-chip-count'; chip.appendChild(countEl); }
      countEl.textContent = `+${extra}`;
    } else if (countEl) { countEl.remove(); }
    chip.title = extra > 0 ? `${answered.length} models served this turn — click for details` : 'Model that served this turn — click for details';
    chip._rationale = rationale;
  }
  function copyBtn(el) {
    const b = iconBtn(ICON.copy, 'Copy message', () => {
      send({ type: 'copyText', text: el._copyText || '' });
      b.classList.add('ok');
      setTimeout(() => b.classList.remove('ok'), 1000);
      showToast('Copied', b);
    });
    return b;
  }
  function feedbackBtns(requestId) {
    const frag = document.createDocumentFragment();
    const set = (which) => {
      const el = which === 'up' ? up : down, other = which === 'up' ? down : up;
      const now = el.classList.contains('on') ? 'none' : which; // second click un-votes
      el.classList.toggle('on', now === which); other.classList.remove('on');
      if (requestId) send({ type: 'vote', requestId, vote: now });
      showToast(now === 'up' ? 'Liked — prefer this model' : now === 'down' ? 'Disliked — avoid this model' : 'Feedback removed', el);
    };
    const up = iconBtn(ICON.up, 'Like — prefer this model for similar tasks', () => set('up'));
    const down = iconBtn(ICON.down, 'Dislike — avoid this model for similar tasks', () => set('down'));
    frag.appendChild(up); frag.appendChild(down);
    return frag;
  }

  function addUserBubble(text, requestId, ts, attachments, steered) {
    clearEmpty();
    const el = document.createElement('div');
    el.className = 'msg user';
    el._copyText = text;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const body = document.createElement('div'); body.className = 'msg-text';
    const textBody = document.createElement('div'); textBody.className = 'msg-text-body';
    textBody.appendChild(renderMarkdown(text || ''));
    body.appendChild(textBody);
    if (attachments && attachments.length) {
      const atts = document.createElement('div'); atts.className = 'msg-attachments';
      for (const a of attachments) {
        if (a.kind === 'image' && a.dataUrl) {
          // Small square thumb, not the old full preview — one screenshot must not
          // stretch the bubble into a screenful. Click opens it full-size.
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'msg-att-thumb';
          btn.title = a.name ? `${a.name} — click to enlarge` : 'Click to enlarge';
          const img = document.createElement('img');
          img.src = a.dataUrl;
          img.alt = a.name || '';
          btn.appendChild(img);
          btn.addEventListener('click', () => showLightbox(a.dataUrl, a.name));
          atts.appendChild(btn);
        } else {
          const span = document.createElement('span');
          span.className = 'msg-att-chip';
          const ic = document.createElement('span');
          ic.className = 'msg-att-chip-icon';
          ic.innerHTML = iconForKind(a.kind);
          const label = document.createElement('span');
          label.className = 'msg-att-chip-name';
          label.textContent = a.name || '';
          span.appendChild(ic);
          span.appendChild(label);
          atts.appendChild(span);
        }
      }
      body.appendChild(atts);
    }
    const meta = document.createElement('div'); meta.className = 'msg-meta';
    const time = document.createElement('span'); time.className = 'ts'; time.textContent = fmtTime(ts);
    meta.appendChild(time);
    if (steered) {
      // Mid-turn steer: the message joined the RUNNING turn's input at the next step boundary —
      // the badge tells the user it was accepted (not queued behind the turn) and when the
      // model will actually read it.
      const st = document.createElement('span'); st.className = 'msg-steered';
      st.textContent = 'steered · next step';
      st.title = 'Sent while the agent was working — the model reads it at the next step, not instantly (a model call already in flight can\'t be changed)';
      meta.appendChild(st);
    }
    meta.appendChild(copyBtn(el));
    if (requestId) meta.appendChild(iconBtn(ICON.revert, 'Revert to here (restore workspace + chat to before this message)', () => send({ type: 'revertTo', requestId })));
    bubble.appendChild(body); bubble.appendChild(meta);
    el.appendChild(bubble);
    // Start a new turn group: the command plus whatever replies/follow below it.
    currentTurn = document.createElement('div');
    currentTurn.className = 'turn';
    currentTurn.appendChild(el);
    activeThreadEl.appendChild(currentTurn);
    clampUserText(body, textBody); // collapse long questions with a See more / See less toggle
    if (requestId) userTargets.set(requestId, el);
    if (requestId) startTimes.set(requestId, ts || Date.now());
    scrollDown();
  }

  // Collapse a long user question to a few lines, with a See more / See less toggle so
  // it doesn't dominate the viewport while pinned. Must run after the element is in the DOM.
  function clampUserText(body, textBody) {
    textBody.classList.add('clamped');
    if (textBody.scrollHeight <= textBody.clientHeight + 4) { textBody.classList.remove('clamped'); return; }
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'see-toggle';
    toggle.textContent = 'See more';
    toggle.addEventListener('click', () => {
      const clamped = textBody.classList.toggle('clamped');
      toggle.textContent = clamped ? 'See more' : 'See less';
      // A pinned question only works while it is CLAMPED to a few lines. Expanded, it can be
      // taller than the viewport — and a sticky box taller than its scrollport cannot stick,
      // so it just parks over the answer (it is opaque and sits at z-index 2) and the turn
      // looks broken. Expanding therefore un-pins it and it scrolls away like normal content.
      const msg = textBody.closest('.msg.user');
      if (msg) msg.classList.toggle('expanded', !clamped);
    });
    body.appendChild(toggle); // sits directly under the text, inside the left column
  }

  // One icon-led stat for the reply footer: [icon][value]. Icons give the numbers a
  // shape — a bare "· 12.4k in · 1.1k out · 32s" string read as one undifferentiated
  // tail, while [chip]tokens [clock]32s let the eye land on each piece (2026-09-05).
  function footStat(iconSvg, value, title) {
    const s = document.createElement('span');
    s.className = 'foot-stat';
    if (title) s.title = title;
    const ic = document.createElement('span'); ic.className = 'foot-stat-icon'; ic.innerHTML = iconSvg;
    const v = document.createElement('span'); v.className = 'foot-stat-value'; v.textContent = value;
    s.appendChild(ic); s.appendChild(v);
    return s;
  }

  // Turn-wide token accounting for the footer. A multi-model turn must NOT show only the
  // final model's usage — that row disagrees with the "Served this turn" popover, which
  // sums every model that wrote tokens. Prefer the rationale aggregate (matches the
  // popover exactly); fall back to the final message's own usage when no rationale exists.
  function footerTokens(rationale, usage) {
    const answered = ((rationale && rationale.answered) || []).filter((a) => a && (a.inputTokens || a.outputTokens));
    if (answered.length) {
      return {
        total: answered.reduce((n, a) => n + a.inputTokens + a.outputTokens, 0),
        inTok: answered.reduce((n, a) => n + a.inputTokens, 0),
        outTok: answered.reduce((n, a) => n + a.outputTokens, 0),
        models: answered.length,
      };
    }
    if (usage && (usage.promptTokens || usage.completionTokens)) {
      return {
        total: (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0),
        inTok: usage.promptTokens ?? 0,
        outTok: usage.completionTokens ?? 0,
        models: 1,
      };
    }
    return null;
  }

  function assistantFooter(el, info, ts, requestId, rationale) {
    const foot = document.createElement('div'); foot.className = 'msg-foot';
    const left = document.createElement('span'); left.className = 'foot-left';
    // Model name only — the time is already shown on the user bubble of this turn, and
    // stamping it here too made a sub-minute Q+A read "1:02 AM" twice in one bubble.
    // ONE model affordance: when the turn was smart-routed the model name renders as a
    // compact "served by" chip (primary server + folded "+N" for the rest) that opens
    // the "Served this turn" popover — replacing the old "+N" badge and (?) icon.
    // Otherwise it is plain text. Next to it, icon-led stats — model, tokens, duration,
    // failovers — the same small info line providers like LM Studio show under a reply.
    const model = (info && info.model) || '';
    const canExplain = rationale && ((rationale.answered && rationale.answered.length) || (rationale.entries && rationale.entries.length));
    if (canExplain) {
      left.appendChild(makeServedChip(model, rationale));
    } else {
      const name = document.createElement('span'); name.className = 'foot-model'; name.textContent = model;
      left.appendChild(name);
    }
    const toks = footerTokens(rationale, info && info.usage);
    if (toks) {
      // Both directions visible — providers show in/out, not a single total — but the
      // numbers still sum every model that wrote tokens so they match the popover.
      const detail = `${fmtTokens(toks.inTok)} in · ${fmtTokens(toks.outTok)} out`;
      const title = toks.models > 1
        ? `${fmtTokens(toks.total)} tokens · ${detail} — across ${toks.models} models`
        : `${fmtTokens(toks.total)} tokens · ${detail}`;
      left.appendChild(footStat(ICON.coins, detail, title));
    }
    if (info && info.duration) left.appendChild(footStat(ICON.clock, info.duration, 'Time to answer'));
    if (info && info.failovers) {
      left.appendChild(footStat(ICON.routing, `${info.failovers}`, `${info.failovers} failover${info.failovers > 1 ? 's' : ''} — rerouted mid-turn`));
    }
    const acts = document.createElement('span'); acts.className = 'foot-acts';
    acts.appendChild(copyBtn(el));
    acts.appendChild(feedbackBtns(requestId));
    foot.appendChild(left); foot.appendChild(acts);
    foot._acts = acts;
    foot._servedChip = left.querySelector('.served-chip') || null;
    return foot;
  }

  // Rebuild a finished assistant message from the transcript. Mirrors the live render so a
  // re-render (e.g. after "Revert to here" or a session switch) keeps the "Reasoning" and
  // "Worked for Ns" disclosures plus the model/usage/secs footer — instead of dropping them.
  function renderAssistantStatic(text, model, ts, secs, details) {
    clearEmpty();
    const el = document.createElement('div');
    el.className = 'msg assistant';
    details = details || {};
    // With a structured report present, `.text` still carries the legacy markdown serialization
    // for old readers — strip it here (shared emit/strip implementation) and render ONLY the
    // ResultCard below. New data never round-trips through markdown.
    const displayText = details.workReport ? stripLegacyMarkdown(text || '', details.workReport) : (text || '');
    el._copyText = displayText;
    const steps = (details.steps || []).filter(Boolean);
    const hasReasoning = !!details.reasoning && !steps.some((s) => s.name === 'reasoning');

    // Chronological flow — same visual as live agent runs (Phase 1b).
    const flow = document.createElement('div'); flow.className = 'flow';

    // Reasoning block goes first (it preceded the work, like in live runs).
    if (hasReasoning) {
      const reasoningBlock = buildReasoningBlock(details.reasoning, undefined, false);
      reasoningBlock.classList.remove('streaming'); // Static render
      flow.appendChild(reasoningBlock);
    }

    // Tool cards and text segments interleaved in recorded step order. Every groupable call
    // (readFile/grep/glob/listDir) renders as the flat glyph+verb+targets row — even a run of
    // one; only edit/terminal-type tools use the bordered card.
    let pendingGroup: { name: string; items: typeof steps } | null = null;
    const flushGroup = () => {
      if (!pendingGroup) return;
      flow.appendChild(buildToolGroupRow(pendingGroup.items));
      pendingGroup = null;
    };
    // Consecutive reasoning steps collapse into ONE "Thought for Ns" row — text joined with a
    // blank line, durations summed — matching the live view's back-to-back burst merge
    // (upsertTool); a replay used to re-stack them as a dozen 1-second "Thought" lines.
    let pendingThought: { texts: string[]; durMs: number; tc?: string } | null = null;
    const flushThought = () => {
      if (!pendingThought) return;
      const block = buildReasoningBlock(pendingThought.texts.join('\n\n'), pendingThought.tc, false, pendingThought.durMs || undefined);
      block.classList.remove('streaming'); // Static render
      flow.appendChild(block);
      pendingThought = null;
    };
    steps.forEach((step) => {
      if (step.name === 'reasoning' && step.content) {
        flushGroup();
        // durationMs rides the persisted step — without it the replay shows a bare "Thought"
        // where the live run showed "Thought for Ns".
        if (!pendingThought) pendingThought = { texts: [], durMs: 0, tc: step.toolCallId };
        pendingThought.texts.push(step.content);
        pendingThought.durMs += step.durationMs || 0;
      } else if (GROUPABLE_TOOL_NAMES.has(step.name)) {
        flushThought();
        if (pendingGroup && pendingGroup.name === step.name) pendingGroup.items.push(step);
        else { flushGroup(); pendingGroup = { name: step.name, items: [step] }; }
      } else {
        flushThought();
        flushGroup();
        flow.appendChild(buildToolCard(step));
      }
    });
    flushThought();
    flushGroup();

    // Main answer text at the end (matches live: text segment appended after tool cards).
    if (displayText) {
      const seg = document.createElement('div'); seg.className = 'flow-text bubble';
      seg.appendChild(renderMarkdown(displayText));
      flow.appendChild(seg);
    }

    // Collapse tool cards/reasoning into "Worked for Ns" — same treatment the live run got via
    // finalizeWork. Without this, reopening/switching back to a session showed every tool call as
    // a flat, uncollapsed list instead of matching what it looked like while live.
    collapseFlowTimeline(flow, secs, null,
      details.workReport ? [`${fmtTokens(details.workReport.telemetry.inputTokens + details.workReport.telemetry.outputTokens)} tok`] : undefined);

    // Structured work report → the SAME ResultCard the live turn mounted (live == replay).
    // Entries persisted before WorkReportData have none and just keep their legacy markdown.
    if (details.workReport) {
      const report = details.workReport;
      const card = createResultCard(report, {
        onDiffFile: (p) => send({ type: 'diffCheckpointFile', id: report.checkpointId || '', uri: p }),
      });
      if (card) flow.appendChild(card);
    }

    // Only attach flow if it has children (pure-text ask-mode: just the text seg).
    if (flow.children.length) el.appendChild(flow);

    // Pass requestId + rationale so a replayed turn keeps the SAME footer affordances a live one
    // has: working like/dislike votes and the "served by" chip. Both used to be lost here, so
    // every reload/session switch silently stripped them from the transcript.
    el.appendChild(assistantFooter(el, {
      model: model || '',
      usage: details.usage,
      duration: secs != null ? fmtDuration(secs) : undefined,
    }, ts, details.requestId, details.rationale));
    (currentTurn || activeThreadEl).appendChild(el);
  }

  function ensureTarget(requestId, platform, model) {
    let t = targets.get(requestId);
    if (t) return t;
    clearEmpty();
    const el = document.createElement('div');
    el.className = 'msg assistant';
    el._copyText = '';
    // Chronological "flow": tool cards, reasoning blocks, and streamed text segments append
    // here in the order events arrive (professional agent timeline, like Cursor/Copilot/OC).
    // `tools` aliases the flow so existing tool/failover/reasoning code keeps working.
    const flow = document.createElement('div'); flow.className = 'flow';
    const statusEl = document.createElement('div');
    statusEl.className = 'agent-status';
    statusEl.innerHTML = `<span class="agent-dots"><span></span><span></span><span></span></span><span class="agent-label"></span><span class="agent-caret">▍</span><span class="agent-elapsed"></span>`;
    // `bubble` stays AFTER the flow for interactive cards (approvals/plans/askUser) and the
    // non-streamed final answer — keeping those paths untouched.
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    // statusEl sits AFTER the flow so the live "Working." indicator appears at the END of
    // the activity feed (below tool cards / streaming text), matching Antigravity — not as a
    // header above. It's hidden on completion by stopStatusTimer(); the flow then collapses
    // into the "Worked for Ns ▼" summary.
    el.appendChild(flow);
    el.appendChild(statusEl);
    el.appendChild(bubble);
    (currentTurn || activeThreadEl).appendChild(el);
    const modelStr = model ? `${platform || ''}/${model}` : '';
    t = {
      el, body: bubble, tools: flow, flow, currentText: null, statusEl,
      statusLabel: statusEl.querySelector('.agent-label'), statusCaret: statusEl.querySelector('.agent-caret'), statusElapsed: statusEl.querySelector('.agent-elapsed'),
      toolRunning: false, activeTool: null, model: modelStr, requestId, workReport: null,
      // Grouped-read state (docs/UI_POLISH_TOOL_REASONING_2026-09-02.md item 1) — see upsertTool.
      // toolMsgs is the one source of truth a group's DOM gets rebuilt from on every update, so
      // the live rendering can never drift from what buildToolGroupRow (also used by the static
      // replay path) would have produced for the same data.
      toolMsgs: new Map(),
      pendingReadGroup: null,
    };
    targets.set(requestId, t);
    scrollDown();
    return t;
  }

  // ---------- live "agent is working" status line ----------
  // Rolling verbs for the thinking phase (Claude-Code-style): while no concrete tool verb or
  // streaming response applies, the spinner cycles through these. Lowercase; capitalized on
  // display.
  const THINKING_VERBS = [
    'cogitating', 'pondering', 'mulling', 'ruminating', 'deliberating', 'meditating',
    'cerebrating', 'contemplating', 'reflecting',
    'reasoning', 'thinking', 'weighing', 'puzzling', 'untangling', 'deciphering', 'decoding',
    'parsing', 'calculating', 'computing', 'crunching', 'processing', 'percolating', 'marinating',
    'simmering', 'stewing', 'steeping', 'brewing', 'distilling', 'fermenting', 'cooking', 'baking',
    'stitching', 'weaving', 'knitting', 'folding', 'spinning', 'forging', 'crafting', 'shaping',
    'polishing', 'sanding', 'tinkering', 'fiddling', 'toying', 'wrangling', 'herding', 'juggling',
    'conjuring', 'summoning', 'divining', 'channeling', 'crystallizing', 'synthesizing',
    'orchestrating', 'scheming', 'dreaming', 'noodling', 'booping', 'combobulating', 'typing',
    'writing', 'doodling', 'scribbling', 'sketching',
  ];
  // "Idle thinking" labels get the rolling verb instead of the literal word. "Responding…" is in
  // on purpose: a 10-30s TTFT wait behind a static label read as frozen (nemotron-3-ultra-free).
  const IDLE_LABELS = new Set(['Thinking…', 'Working…', 'Working.', 'Reasoning…', 'Responding…']);
  // Random gap between verb rotations, 2–5s, so the rolling word doesn't feel metronomic.
  function nextRotateDelay() { return 2000 + Math.floor(Math.random() * 3001); }
  // Pick a whimsical verb different from the previous one (avoids the same word twice
  // in a row, which reads like a frozen label). `prevDisplay` is the last shown "Verb…".
  function pickThinkingVerb(prevDisplay) {
    const prev = String(prevDisplay || '').toLowerCase().replace(/…$/, '');
    let base = prev, guard = 0;
    while (base === prev && guard++ < 8) base = THINKING_VERBS[Math.floor(Math.random() * THINKING_VERBS.length)];
    return base.charAt(0).toUpperCase() + base.slice(1) + '…';
  }
  // Type a verb out one character at a time with a trailing cursor. Takes the Target object,
  // not a requestId: a `targets.get()` lookup from a background pane's interval tick reads
  // whichever session's map the module-level binding points at right then.
  function typeVerb(t, fullVerb) {
    if (!t || !t.statusLabel) return;
    if (t._typeTimer) { clearInterval(t._typeTimer); t._typeTimer = null; }
    const speed = 45; // ms per character — brisk but legible
    let i = 0;
    const reveal = () => {
      i++;
      t.statusLabel.textContent = fullVerb.slice(0, i);
      if (i >= fullVerb.length) { clearInterval(t._typeTimer); t._typeTimer = null; }
    };
    reveal(); // first char immediately so it never looks empty
    t._typeTimer = setInterval(reveal, speed);
  }
  // Set the rolling status label. While a tool is running, only that tool's own updates
  // (opts.tool) or a terminal revert (opts.done) may change the label — stray reasoning
  // deltas / text chunks must NOT clobber the live tool verb. Returns true if it wrote.
  function setStatusLabel(requestId, text, opts) {
    const t = targets.get(requestId);
    if (!t || !t.statusLabel) return false;
    opts = opts || {};
    if (t.toolRunning && !opts.force && !opts.tool && !opts.done) return false;
    if (opts.tool) t.toolRunning = true;
    if (opts.done) t.toolRunning = false;
    if (text != null) {
      // A real label is being written — force the row visible again in case an earlier
      // planProposed/askUserPrompt card hid it via stopStatusTimer(id, true). Guarded on
      // `text != null` so this never unhides an empty row on an opts.done-only call.
      if (t.statusEl) t.statusEl.classList.remove('hidden');
      if (IDLE_LABELS.has(text)) {
        // Engage the rolling verb ONCE: 'Responding…' arrives on every chunk, and re-picking a
        // verb per token would flicker the label instead of typing it out.
        if (!t.rotating) {
          t.rotating = true;
          t.rotateWord = pickThinkingVerb(t.rotateWord);
          t.nextRotateAt = Date.now() + nextRotateDelay();
          typeVerb(t, t.rotateWord);
        }
        if (t.statusCaret) t.statusCaret.classList.remove('hidden');
      } else {
        t.rotating = false;
        if (t._typeTimer) { clearInterval(t._typeTimer); t._typeTimer = null; }
        if (t.statusCaret) t.statusCaret.classList.add('hidden');
        t.statusLabel.textContent = text;
      }
    }
    return true;
  }
  function startStatusTimer(requestId) {
    if (statusTimers.has(requestId)) return; // already ticking
    // Snapshot this pane's Maps now: `update` runs on a 500ms interval that outlives this tick,
    // by which time the module-level bindings may point at another session's pane.
    const targetsRef = targets;
    const statusTimersRef = statusTimers;
    const start = startTimes.get(requestId) || Date.now();
    const tgt = targetsRef.get(requestId);
    if (tgt) tgt.startedAt = start; // remember the epoch so finalizeWork can compute "Worked for Ns"
    const update = () => {
      const t = targetsRef.get(requestId);
      if (!t || !t.statusElapsed) return;
      t.statusElapsed.textContent = fmtDuration(Math.max(0, Math.round((Date.now() - start) / 1000)));
      // Roll the whimsical thinking verb on a random 2–5s cadence while in the
      // thinking phase and no tool is running (a running tool owns the label via
      // its own activity verb).
      if (t.rotating && !t.toolRunning && Date.now() >= (t.nextRotateAt || 0)) {
        t.rotateWord = pickThinkingVerb(t.rotateWord);
        t.nextRotateAt = Date.now() + nextRotateDelay();
        typeVerb(t, t.rotateWord);
      }
    };
    update();
    statusTimersRef.set(requestId, setInterval(update, 500));
  }
  function stopStatusTimer(requestId, hide) {
    const id = statusTimers.get(requestId);
    if (id) { clearInterval(id); statusTimers.delete(requestId); }
    const t = targets.get(requestId);
    if (t?._typeTimer) { clearInterval(t._typeTimer); t._typeTimer = null; }
    if (hide) {
      if (t && t.statusEl) t.statusEl.classList.add('hidden');
    }
  }
  // Collapse a flow's tool cards and think-blocks behind "Worked for Ns" so the answer shows
  // first. Shared by the live finish path AND static reconstruction — a reopened session used
  // to show the trace flat because only the live path collapsed it.
  function collapseFlowTimeline(flow, elapsedSeconds, planEl, extraStats) {
    if (!flow) return;

    // Drop empty text segments — multiple tool calls each reset currentText, leaving
    // blank .flow-text divs in the flow that create visual whitespace.
    Array.from(flow.children)
      .filter((el) => el.classList.contains('flow-text') && !el.textContent.trim())
      .forEach((el) => el.remove());

    if (flow.children.length === 0) { flow.remove(); return; }

    // Split at the LAST tool card / reasoning block: everything through it is the working
    // timeline, everything after is the answer — dumping all streamed text below the tools
    // buried the answer under thinking-out-loud.
    const children = Array.from(flow.children);
    let lastWorkIdx = -1;
    for (let i = 0; i < children.length; i++) {
      // `.tm-tool-group` counts as work too: a turn made only of grouped reads had no recognised
      // work node, so the whole timeline sat outside the disclosure.
      if (children[i].classList.contains('tm-tool-card')
        || children[i].classList.contains('tm-tool-group')
        || children[i].classList.contains('tm-reasoning')) lastWorkIdx = i;
    }
    // No tools and no reasoning ran — this is a plain text answer, leave it exactly as is.
    if (lastWorkIdx === -1) return;

    // The answer is the LAST text segment and must never be swept into the timeline, even when
    // a tool card streamed after it (weak models interleave text and reasoning).
    let answerNode = null;
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i].classList.contains('flow-text') && children[i].textContent.trim()) { answerNode = children[i]; break; }
    }

    // Timeline = chronological prefix through the last work node, minus the answer and the plan
    // (planEl sits at the top of the flow and is a persistent overview, not step noise).
    const timelineNodes = children.slice(0, lastWorkIdx + 1).filter((el) => el !== answerNode && el !== planEl);
    // Nothing left to collapse once the answer and plan are excluded — leave the flow as-is.
    if (!timelineNodes.length) return;
    // Duration only — the user asked for no tool/thought counts in the summary line
    // (2026-09-01): "Worked for 12s", not "Worked for 12s · 3 tool uses · 2 thoughts".
    const parts = [];
    if (elapsedSeconds != null) parts.push(`Worked for ${fmtDuration(elapsedSeconds)}`);
    // Token totals come from the turn's WorkReportData.telemetry when present — the single
    // accounting source; the summary never recomputes them.
    if (extraStats && extraStats.length) parts.push(...extraStats);

    const det = document.createElement('details');
    det.className = 'work-summary';
    const sum = document.createElement('summary');
    sum.className = 'work-sum-label';
    sum.textContent = parts.join('  ·  ') || 'Worked';
    det.appendChild(sum);

    // Preserve chronological order inside the timeline: tools and interim text stay interleaved
    // exactly as they streamed, so expanding the summary reads as a real step-by-step trace.
    flow.insertBefore(det, timelineNodes[0]);
    timelineNodes.forEach((n) => det.appendChild(n));
    // Re-anchor the final answer BELOW the collapsed timeline so it's always the visible, bottom
    // element — even if it originally streamed before the last tool/reasoning node.
    if (answerNode) flow.appendChild(answerNode);
  }

  // Finalize a live turn's flow: collapse it (see collapseFlowTimeline) using the run's actual
  // elapsed time, then settle the streaming UI state.
  function finalizeWork(requestId) {
    const t = targets.get(requestId);
    if (!t) return;
    // Strip the streaming class (not just null the pointer) — otherwise this segment's own
    // last block keeps matching the CSS blinking-cursor selector forever (see toolStatus.ts's
    // closeTextSegment for the same fix on the mid-turn tool/reasoning-interrupt path).
    if (t.currentText) t.currentText.classList.remove('streaming');
    t.currentText = null;
    if (!t.flow) return;
    const elapsed = t.startedAt ? Math.round((Date.now() - t.startedAt) / 1000) : null;
    // The workReport message precedes assistantMessage, so the telemetry is already here when
    // the flow collapses — feed its token totals into the "Worked for Ns" summary.
    const rep = t.workReport;
    collapseFlowTimeline(t.flow, elapsed, t.planEl,
      rep ? [`${fmtTokens(rep.telemetry.inputTokens + rep.telemetry.outputTokens)} tok`] : undefined);
    scrollDown();
  }

  function submitChat() {
    const text = input.value.trim();
    if (busy && !text && pendingAttachments.length === 0) { send({ type: 'cancel', requestId: 'current', sessionId: viewedSessionId }); return; }
    if (!text && pendingAttachments.length === 0) return;
    const requestId = newId();
    if (busy) {
      // Mid-turn: the host queues it behind the running turn instead of cancelling that turn;
      // its bubble appears when it actually runs (userEcho), in order, below the finished turn.
      queuedSends.set(requestId, { sessionId: viewedSessionId, text });
      renderQueued();
      send({
        type: 'sendMessage', requestId, text, queued: true,
        mode: currentMode, model: currentModel, reasoningEffort: currentReasoning,
        attachments: pendingAttachments,
        attachmentKinds: pendingAttachments.map((a) => a.kind),
      });
      input.value = '';
      pendingAttachments = [];
      renderChips();
      syncComposer();
      return;
    }
    // Send a preview of pending visual attachments in the user bubble so the user
    // sees what they attached (data URLs only — the host keeps the canonical copy).
    const previews = pendingAttachments
      .filter((a) => a.kind === 'image' && a.dataUrl)
      .map((a) => ({ kind: 'image', name: a.name, dataUrl: a.dataUrl }));
    // A background session's live updates may have last repointed targets/currentTurn/etc at
    // ITS pane — explicitly (re)activate the viewed session's own pane before rendering the
    // just-typed message, since this call happens outside the message-dispatch activation.
    activatePane(viewedSessionId);
    addUserBubble(text, requestId, Date.now(), pendingAttachments.map((a) => ({ kind: a.kind, name: a.name, dataUrl: a.dataUrl })));
    deactivatePane();
    send({
      type: 'sendMessage', requestId, text,
      mode: currentMode, model: currentModel, reasoningEffort: currentReasoning,
      attachments: pendingAttachments,
      attachmentKinds: pendingAttachments.map((a) => a.kind),
    });
    input.value = '';
    syncComposer(); // regrow + hints + send button after clearing
    pendingAttachments = [];
    renderChips();
    updateSendEnabled();
  }

  $('#btn-send').addEventListener('click', submitChat);
  $('#scroll-bottom').addEventListener('click', () => stickToBottom(true));
  input.addEventListener('keydown', (e) => {
    if (!acPop.classList.contains('hidden')) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveAc(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveAc(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); acceptAc(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeAc(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submitChat(); }
  });
  input.addEventListener('input', () => { autoGrow(); updateAutocomplete(); updateSendEnabled(); updateInputHints(); });
  // ---------- hint row + prompt lint ----------
  // The micro-line under the textarea: key hints on an empty draft, or a nudge while the
  // draft names nothing the agent can locate. Pure string work, runs on every keystroke. A
  // nudge, not a rewrite: only the user can name the missing file.
  const inputHints = $('#input-hints');
  const hintDefaults = $('#hint-defaults');
  const hintLint = $('#hint-lint');

  /** True when the draft points at something the agent can actually go find. */
  function namesATarget(text) {
    return /@\S/.test(text)                                          // @mention
      || /`[^`]+`/.test(text)                                        // `identifier` / `path`
      || /[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|css|html|md|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|sh|yml|yaml|toml|sql)\b/i.test(text)
      || /[\w-]+\/[\w-]+/.test(text)                                 // src/router/picker
      || /\b\w+\(\)/.test(text)                                      // foo()
      || /\b[a-z][a-z0-9]*[A-Z]\w*\b/.test(text)                     // camelCase
      || /\b[A-Z][a-z0-9]+[A-Z]\w*\b/.test(text);                    // PascalCase
  }

  const ERROR_TALK = /\b(?:errors?|crash(?:e[sd])?|exceptions?|stack ?trace|traceback|fail(?:s|ed|ing|ure)?|broken|not working|does(?:n'?t| not) work)\b/i;

  /** One hint for the draft, or null. Conservative on purpose: a lint that fires on everything
   *  gets tuned out, and it must clear as the user adds detail. */
  function lintDraft(text) {
    if (text.startsWith('/')) return null;            // slash commands carry their own scope
    if (pendingAttachments.length > 0) return null;   // a chip already supplies the context
    if (namesATarget(text)) return null;
    const words = text.split(/\s+/).length;
    if (words > 40) return null;                      // an essay has given its detail; stop nagging
    if (ERROR_TALK.test(text) && !text.includes('```'))
      return { key: '@', label: 'paste the error output, or attach a screenshot' };
    if (words <= 8)
      return { key: '@', label: 'name a file so the agent starts in the right place' };
    return null;
  }

  function updateInputHints() {
    const draft = input.value.trim();
    const lint = draft ? lintDraft(draft) : null;
    if (lint) {
      hintLint.textContent = '';
      const key = document.createElement('span');
      key.className = 'hint-key';
      key.textContent = lint.key;
      hintLint.append(key, ' ' + lint.label);
    }
    hintDefaults.classList.toggle('hidden', draft.length > 0);
    hintLint.classList.toggle('hidden', !lint);
    inputHints.classList.toggle('lint', !!lint);
    inputHints.classList.toggle('hidden', draft.length > 0 && !lint);
  }
  /** Programmatic composer writes bypass the 'input' event — call this after setting value. */
  function syncComposer() { autoGrow(); updateSendEnabled(); updateInputHints(); }
  updateInputHints(); // a fresh composer is empty — show the default key hints straight away
  input.addEventListener('click', updateAutocomplete);
  input.addEventListener('blur', () => setTimeout(closeAc, 120));
  function autoGrow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 220) + 'px'; }
  // Disable the send button when there's nothing to send (no text and no attachments).
  // While busy it becomes the Stop button, which must stay clickable.
  /** Send / spinner / stop — and, mid-turn with something typed, Send again (it queues). */
  function paintSendButton() {
    const sb = $('#btn-send');
    if (!sb) return;
    const hasDraft = input.value.trim().length > 0 || pendingAttachments.length > 0;
    if (busy && hasDraft) {
      sb.innerHTML = ICON.send;
      sb.title = 'Queue — sends when the current turn finishes';
      sb.classList.remove('stopping');
      return;
    }
    sb.innerHTML = busy ? (streaming ? ICON.stop : SEND_SPINNER) : ICON.send;
    sb.title = busy ? 'Stop' : 'Send (Enter)';
    sb.classList.toggle('stopping', busy);
  }

  /** Messages waiting behind the viewed session's running turn, shown above the composer. */
  const queuedSends = new Map(); // requestId -> { sessionId, text }
  function renderQueued() {
    let strip = $('#queued-strip');
    if (!strip) {
      strip = document.createElement('div');
      strip.id = 'queued-strip';
      strip.className = 'queued-strip';
      composer.parentElement.insertBefore(strip, composer);
    }
    strip.textContent = '';
    for (const [, q] of queuedSends) {
      if (q.sessionId !== viewedSessionId) continue;
      const row = document.createElement('div');
      row.className = 'queued-item';
      row.textContent = q.text;
      row.title = 'Queued — runs when the current turn finishes';
      strip.appendChild(row);
    }
    strip.hidden = strip.childElementCount === 0;
  }

  // ---------- detach: collapse a running turn into a background-work card ----------
  // Pure view state per pane — the run is host-side and unaffected. The card mirrors the live
  // turn's own status line (verb + elapsed already ticking in .agent-status) so it costs no
  // extra bookkeeping; finishing flips it to a "View result" state.
  const detachCards = new Map(); // sessionId -> card element

  function lastTurnTarget(p) {
    const vals = [...p.targets.values()];
    return vals.length ? vals[vals.length - 1] : null;
  }

  function ensureDetachCard(p) {
    let card = detachCards.get(p.id);
    if (card && card.isConnected) return card;
    if (!card) {
      card = document.createElement('div');
      card.className = 'detach-card';
      card.innerHTML = `<span class="agent-dots"><span></span><span></span><span></span></span>
        <div class="detach-card-main"><div class="detach-card-title"></div><div class="detach-card-sub"></div></div>
        <button type="button" class="detach-reattach"></button>`;
      card.querySelector('.detach-reattach').addEventListener('click', () => {
        send({ type: 'closePopOut' }); // attach = the pop-out window goes away too
        setPaneDetached(p, false);
      });
      detachCards.set(p.id, card);
    }
    // A transcript rebuild (revert-to-here) wipes pane children — re-attach the card.
    if (!card.isConnected) p.el.appendChild(card);
    return card;
  }

  function updateDetachCard(p) {
    if (!p.detached) return;
    const card = ensureDetachCard(p);
    const t = lastTurnTarget(p);
    const title = card.querySelector('.detach-card-title');
    const sub = card.querySelector('.detach-card-sub');
    const btn = card.querySelector('.detach-reattach');
    if (p.busy) {
      title.textContent = 'Working in background';
      const label = t?.statusLabel?.textContent?.trim();
      const elapsed = t?.statusElapsed?.textContent;
      sub.textContent = [label, elapsed].filter(Boolean).join(' · ') || 'the agent is still working';
      btn.textContent = 'Reattach';
    } else {
      title.textContent = 'Finished';
      const secs = t?.startedAt ? Math.max(0, Math.round((Date.now() - t.startedAt) / 1000)) : null;
      sub.textContent = secs != null ? `Done in ${fmtDuration(secs)} — the full transcript is one click away` : 'Done — the full transcript is one click away';
      btn.textContent = 'View result';
      if (p._detachTimer) { clearInterval(p._detachTimer); p._detachTimer = null; }
    }
  }

  function setPaneDetached(p, on) {
    if (!p || p.detached === on) { updateDetachButton(); return; }
    p.detached = on;
    p.el.classList.toggle('detached', on);
    if (on) {
      ensureDetachCard(p);
      if (!p._detachTimer) p._detachTimer = setInterval(() => updateDetachCard(p), 500);
      updateDetachCard(p);
    } else {
      if (p._detachTimer) { clearInterval(p._detachTimer); p._detachTimer = null; }
      if (p.id === viewedSessionId) scrollDown();
    }
    updateDetachButton();
  }

  /** The detach button mirrors the VIEWED pane only — a background session's busy flip must
   *  not surface it (same rule the composer Stop button follows). */
  function updateDetachButton() {
    const btn = $('#btn-detach');
    if (!btn) return;
    const p = viewedSessionId ? panes.get(viewedSessionId) : null;
    if (IS_POPOUT) {
      // Inside the pop-out the same button is ATTACH: always available once a session is
      // viewed (you don't have to wait for a running turn to come back).
      btn.classList.toggle('hidden', !p);
      if (btn.dataset.mode !== 'attach') {
        btn.dataset.mode = 'attach';
        btn.innerHTML = ICON.panelLeft;
        btn.dataset.tooltip = 'Attach — close this window and return to the sidebar';
        btn.setAttribute('aria-label', 'Attach — close this window and return to the sidebar');
      }
      return;
    }
    if (btn.dataset.mode !== 'detach') {
      btn.dataset.mode = 'detach';
      btn.innerHTML = ICON.minimize2;
      btn.dataset.tooltip = 'Detach — the agent keeps working; this view collapses to a status card';
      btn.setAttribute('aria-label', 'Detach — keep the agent working in the background');
    }
    // Toggle: shown while the viewed turn runs (detach) OR while its pane is collapsed
    // (attach).
    btn.classList.toggle('hidden', !(p && (p.busy || p.detached)));
  }

  // ---------- /tasks popover: the viewed session's background tasks, host-fed ----------
  const tasksPop = $('#tasks-pop');
  let tasksPopOpen = false;
  let bgTasks = []; // last 'backgroundTasks' payload for the viewed session

  function taskAge(t, now) {
    const s = Math.max(0, Math.round((now - t.startedAt) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    return `${Math.floor(s / 3600)}h`;
  }

  function renderTasksPop() {
    if (!tasksPop) return;
    tasksPop.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'tasks-pop-head';
    head.textContent = 'Background tasks';
    tasksPop.appendChild(head);
    if (!bgTasks.length) {
      const empty = document.createElement('div');
      empty.className = 'tasks-pop-empty';
      empty.textContent = 'None yet — the agent starts them with runCommand {"background":true} (dev servers, watchers, long builds). `/tasks` lists them too.';
      tasksPop.appendChild(empty);
      return;
    }
    const now = Date.now();
    for (const t of bgTasks) {
      const row = document.createElement('div');
      row.className = 'tasks-row';
      const glyph = t.status === 'running' ? '●' : t.status === 'exited' ? '✓' : '✕';
      const state = t.status === 'running'
        ? `running ${taskAge(t, now)}`
        : `${t.status}${t.note ? ` — ${t.note}` : ''}`;
      const g = document.createElement('span');
      g.className = `tasks-glyph tasks-${t.status}`;
      g.textContent = glyph;
      const cmd = document.createElement('span');
      cmd.className = 'tasks-cmd';
      cmd.textContent = t.command;
      cmd.title = t.command;
      const st = document.createElement('span');
      st.className = 'tasks-state';
      st.textContent = state;
      row.append(g, cmd, st);
      if (t.status === 'running') {
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'tasks-stop';
        stop.textContent = 'Stop';
        stop.title = `Kill ${t.id}`;
        stop.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'stopBackgroundTask', taskId: t.id }); });
        row.appendChild(stop);
      }
      tasksPop.appendChild(row);
    }
  }

  function updateTasksBadge() {
    const badge = $('#tasks-badge');
    // The toolbar icon exists only while a background task is actually RUNNING — exited/killed
    // rows stay in the registry (and /tasks) but aren't live work, so they don't hold the icon.
    const btn = $('#btn-tasks');
    const running = bgTasks.filter((t) => t.status === 'running').length;
    const hasTasks = running > 0;
    if (btn) {
      btn.classList.toggle('hidden', !hasTasks);
      if (!hasTasks && tasksPopOpen) setTasksPop(false);
    }
    if (!badge) return;
    badge.textContent = running > 9 ? '9+' : String(running);
    badge.classList.toggle('hidden', running === 0);
  }

  let tasksPopTimer = null; // re-renders ages ("running 3m") while the popover is open
  function setTasksPop(open) {
    tasksPopOpen = open;
    if (tasksPopTimer) { clearInterval(tasksPopTimer); tasksPopTimer = null; }
    if (tasksPop) tasksPop.classList.toggle('hidden', !open);
    if (open) {
      renderTasksPop();
      tasksPopTimer = setInterval(renderTasksPop, 5000); // ages tick without a refetch
      send({ type: 'listBackgroundTasks' }); // always fresh — tasks spawn/exit mid-turn
    }
  }

  function updateSendEnabled() {
    const sb = $('#btn-send');
    paintSendButton();
    if (busy) { sb.disabled = false; return; }
    sb.disabled = input.value.trim().length === 0 && pendingAttachments.length === 0;
  }

  // ---------- per-session composer state (draft / model / mode / reasoning / attachments) ----------
  // The thread is already session-isolated; this stashes the composer for the session we're
  // leaving and restores it for the one we're entering, so each tab keeps its own in-progress
  // message and settings — like separate chat tabs.
  const composerState = new Map(); // sessionId -> { draft, model, mode, reasoning, attachments }
  /** Composer text typed before any session exists (viewedSessionId is null until the host's
   *  first switchSession). Used to be dropped and the box blanked; now adopted by the first
   *  session the host opens. */
  const PENDING_SESSION = ' pending';
  function saveComposer(id) {
    if (!id) return;
    composerState.set(id, {
      draft: input.value,
      model: currentModel,
      mode: currentMode,
      reasoning: currentReasoning,
      attachments: pendingAttachments.slice(),
    });
  }
  function loadComposer(id) {
    const c = composerState.get(id);
    input.value = c ? c.draft : '';
    syncComposer();
    setMode(c ? c.mode : currentMode);
    currentModel = c ? c.model : 'auto';
    currentReasoning = c ? c.reasoning : 'off';
    rebuildModelPicker(); // syncs the model pill label + reasoning availability to currentModel
    pendingAttachments = c && c.attachments ? c.attachments.slice() : [];
    renderChips();
    autoGrow();
    updateSendEnabled();
  }
  // Persist the draft as the user types, so a background switch never loses it. Before the
  // first session exists it goes to the PENDING_SESSION bucket rather than nowhere.
  input.addEventListener('input', () => { saveComposer(viewedSessionId || PENDING_SESSION); });

  $('#btn-attach').addEventListener('click', () => send({ type: 'attachFromWorkspace' }));
  $('#btn-announcements').addEventListener('click', () => toggleAnnouncements());
  $('#btn-detach').addEventListener('click', () => {
    if (IS_POPOUT) { send({ type: 'closePopOut' }); return; } // attach from inside the window
    const p = viewedSessionId ? panes.get(viewedSessionId) : null;
    if (!p) return;
    if (p.detached) {
      // Attach: close the pop-out window and restore the inline transcript.
      send({ type: 'closePopOut' });
      setPaneDetached(p, false);
    } else {
      // Detach: move the live view into its own independent window, then collapse to card.
      send({ type: 'popOut', sessionId: viewedSessionId });
      setPaneDetached(p, true);
    }
  });
  $('#btn-tasks').addEventListener('click', (e) => { e.stopPropagation(); setTasksPop(!tasksPopOpen); });
  document.addEventListener('click', (e) => {
    if (tasksPopOpen && !e.target.closest('#tasks-pop') && !e.target.closest('#btn-tasks')) setTasksPop(false);
  });
  // The picker popovers close themselves (ui/primitives/Popover owns click-away, Escape,
  // window blur and tab-hide); only the @// autocomplete popup is closed by hand here.
  window.addEventListener('blur', () => { closeAc(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeAc(); });

  function setModel(value, label) {
    currentModel = value;
    modelPicker.setValue(value, label); // also ends any serving indicator — an explicit pick wins
    updateReasoningAvailability();
  }

  // ── Serving-model state machine on the model pill: selected → serving:A → (failover)
  // serving:B → selected. assistantStart is re-posted by the host on EVERY model selection
  // (including failovers), so it drives the serving states; busy:false — posted in the turn
  // lifecycle's finally — always resets to the user's selection. ──
  function enterServingModel(modelLabel) {
    if (modelLabel) modelPicker.setServing(modelLabel);
  }
  function resetServingModel() {
    modelPicker.setServing(null);
  }

  // ── Context-pressure chip: a circular ring gauge showing how much of the SERVING model's
  // window the most recent request used (from WorkReportData.context — never recomputed).
  // Amber past 70%; hover keeps the exact numbers. ──
  const ctxChip = $('#ctx-chip');
  function updateContextChip(report) {
    const c = report && report.context;
    if (!c || !c.contextWindow || !(c.percent >= 0)) { ctxChip.classList.add('hidden'); return; }
    ctxChip.classList.remove('hidden');
    ctxChip.classList.toggle('warn', c.percent > 70);
    const r = 6.5;
    const circ = 2 * Math.PI * r;
    const off = circ * (1 - Math.min(100, Math.max(0, c.percent)) / 100);
    // Ring + explicit percentage readout — a ring alone was easy to miss at a glance.
    ctxChip.innerHTML =
      `<svg class="ctx-ring" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">`
      + `<circle class="ring-bg" cx="8" cy="8" r="${r}"></circle>`
      + `<circle class="ring-fg" cx="8" cy="8" r="${r}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}"></circle>`
      + `</svg>`
      + `<span class="ctx-pct">${c.percent}%</span>`;
    ctxChip.title = `Context: ${c.percent}% — last request used ~${fmtTokens(c.contextTokens)} of the serving model's ${fmtTokens(c.contextWindow)}-token window`;
  }

  // Image + PDF paste: clipboard data carries images, but not PDFs. We still keep
  // the handler wide so any `image/*` paste (screenshots, snips) just works.
  input.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) {
        const file = it.getAsFile();
        if (!file) continue;
        e.preventDefault();
        addImageAttachmentFromFile(file, 'paste');
      }
    }
  });

  // Drag-and-drop onto the composer: the file is already in hand, so attach it directly. The
  // host is only needed for PDF/DOCX text extraction; images use the dropped file's data URL.
  ['dragenter', 'dragover'].forEach((ev) =>
    composer.addEventListener(ev, (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); composer.classList.add('drag'); } })
  );
  ['dragleave', 'drop'].forEach((ev) =>
    composer.addEventListener(ev, (e) => { e.preventDefault(); composer.classList.remove('drag'); })
  );
  composer.addEventListener('drop', (e) => {
    const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
    if (files.length === 0) return;
    e.preventDefault();
    for (const f of files) addAttachmentFromFile(f, 'drop');
  });

  /** Add a dropped or pasted file as an attachment. Images are added in-process
   *  (data URL is self-contained). PDFs and DOCX are forwarded to the host,
   *  which extracts text + base64 and posts back an attachmentAdded message. */
  function addAttachmentFromFile(file, source) {
    const mime = (file.type || '').toLowerCase();
    if (mime.startsWith('image/')) {
      addImageAttachmentFromFile(file, source);
      return;
    }
    // Non-image files (PDF, DOCX): the sandboxed webview cannot extract text, so forward the
    // bytes to the host, which extracts and replies with `attachmentAdded` like the picker does.
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      send({ type: 'attachFromDataUrl', name: file.name, mime: file.type || mime, dataUrl, source });
      showComposerStatus(`Extracting ${file.name}…`);
    };
    reader.onerror = () => showComposerStatus(`Could not read ${file.name}`);
    reader.readAsDataURL(file);
  }

  function addImageAttachmentFromFile(file, source) {
    // Downscale very large images client-side to keep the data URL small and
    // the prompt cheap. The host also enforces an 8 MB cap; this avoids hitting it.
    if (file.size > 800_000 && typeof createImageBitmap === 'function') {
      createImageBitmap(file).then((bmp) => {
        const maxSide = 1568;
        const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(bmp, 0, 0, w, h);
        c.toBlob((blob) => {
          if (!blob) { addImageAttachmentFromFileRaw(file, source); return; }
          addImageAttachmentFromFileRaw(new File([blob], file.name || 'image', { type: 'image/jpeg' }), source);
        }, 'image/jpeg', 0.85);
      }).catch(() => addImageAttachmentFromFileRaw(file, source));
      return;
    }
    addImageAttachmentFromFileRaw(file, source);
  }
  function addImageAttachmentFromFileRaw(file, source) {
    const reader = new FileReader();
    reader.onload = () => {
      pendingAttachments.push({ kind: 'image', name: file.name || 'image', mime: file.type, dataUrl: reader.result, source });
      renderChips();
      warnIfImageUnsupported('image');
    };
    reader.readAsDataURL(file);
  }

  // ---- shared image downscale (all ingest paths funnel through here) ----
  // The extension host has no canvas, so images arrive full-resolution; downscale here so
  // the small version crosses every downstream hop. A latency/byte win, not a token one.
  function dataUrlToBlob(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const head = dataUrl.slice(0, comma);
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
    const bin = atob(dataUrl.slice(comma + 1));
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }
  /** Resize an image data URL to <=1568px on the long edge (JPEG q0.85) when it's
   *  large; returns the original unchanged when already small or on any failure. */
  async function downscaleImageDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return dataUrl;
    if (typeof createImageBitmap !== 'function') return dataUrl;
    const approxBytes = dataUrl.length * 0.75;
    let bmp;
    try { bmp = await createImageBitmap(dataUrlToBlob(dataUrl)); } catch { return dataUrl; }
    const maxSide = 1568;
    if (Math.max(bmp.width, bmp.height) <= maxSide && approxBytes <= 800_000) return dataUrl;
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(bmp, 0, 0, w, h);
    return await new Promise((resolve) => {
      c.toBlob((blob) => {
        if (!blob) { resolve(dataUrl); return; }
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => resolve(dataUrl);
        r.readAsDataURL(blob);
      }, 'image/jpeg', 0.85);
    });
  }
  function showComposerStatus(text) {
    const s = document.getElementById('footer');
    if (s) { const prev = s.textContent; s.textContent = text; setTimeout(() => { if (s.textContent === text) s.textContent = prev; }, 4000); }
  }

  function iconForKind(k) {
    if (k === 'image') return ICON.image;
    if (k === 'doc') return ICON.doc;
    return ICON.file; // 'file' and 'pdf' share the document outline; tint + label distinguish them
  }

  function extOf(name) {
    const m = /\.([a-z0-9]+)$/i.exec(name || '');
    return m ? m[1].toUpperCase() : '';
  }

  /** Readable one-line subtitle for a card, e.g. "PNG image", "PDF document", "MD". */
  function typeLabelFor(a) {
    if (a.kind === 'image') { const e = extOf(a.name); return e ? `${e} image` : 'Image'; }
    if (a.kind === 'pdf') return 'PDF document';
    if (a.kind === 'doc') return 'Word document';
    const e = extOf(a.name);
    return e || 'Text';
  }

  function renderChips() {
    chipsEl.innerHTML = '';
    pendingAttachments.forEach((a, idx) => {
      const card = document.createElement('div');
      card.className = `att-card ${a.kind || 'file'}`;

      // Tile: real thumbnail for images, type-tinted icon for everything else.
      const tile = document.createElement('div');
      tile.className = 'att-tile';
      if (a.kind === 'image' && a.dataUrl) {
        const img = document.createElement('img');
        img.src = a.dataUrl; img.alt = '';
        tile.appendChild(img);
      } else {
        const ic = document.createElement('span');
        ic.className = 'att-tile-icon';
        ic.innerHTML = iconForKind(a.kind);
        tile.appendChild(ic);
      }

      const meta = document.createElement('div');
      meta.className = 'att-meta';
      const name = document.createElement('span');
      name.className = 'att-name';
      name.textContent = a.name;
      const sub = document.createElement('span');
      sub.className = 'att-sub';
      sub.textContent = typeLabelFor(a);
      meta.append(name, sub);

      const rm = document.createElement('button');
      rm.className = 'att-remove';
      rm.title = 'Remove';
      rm.setAttribute('aria-label', 'Remove attachment');
      rm.innerHTML = ICON.x;
      rm.addEventListener('click', () => { pendingAttachments.splice(idx, 1); renderChips(); });

      card.append(tile, meta, rm);
      chipsEl.appendChild(card);
    });
    updateSendEnabled();
    updateInputHints(); // an attachment silences the lint — re-evaluate on every chip change
  }

  // escapeHtml lives in ./dom (stateless, strict-checked).

  // Inline modal: the webview iframe lacks allow-modals, so window.prompt/confirm/alert are
  // silently blocked. `fields` ⇒ form (string[] | null); no fields ⇒ confirm (true/false).
  function inlineDialog({ title, message, fields, okLabel = 'OK', danger = false }) {
    return new Promise((resolve) => {
      const isForm = Array.isArray(fields) && fields.length > 0;
      const overlay = document.createElement('div');
      overlay.className = 'dlg-overlay';
      const box = document.createElement('div');
      box.className = 'dlg' + (danger ? ' dlg-danger' : '');
      if (title) {
        const h = document.createElement('div'); h.className = 'dlg-title'; h.textContent = title;
        box.appendChild(h);
      }
      if (message) {
        const p = document.createElement('div'); p.className = 'dlg-msg'; p.textContent = message;
        box.appendChild(p);
      }
      const inputs = (fields || []).map((f) => {
        const lab = document.createElement('label'); lab.className = 'dlg-field';
        const sp = document.createElement('span'); sp.textContent = f.label || '';
        let inp;
        if (f.type === 'select') {
          inp = document.createElement('select');
          (f.options || []).forEach((o) => {
            const opt = document.createElement('option');
            opt.value = o.value; opt.textContent = o.label;
            if (o.value === f.value) opt.selected = true;
            inp.appendChild(opt);
          });
        } else {
          inp = document.createElement('input');
          inp.type = f.secret ? 'password' : 'text';
          if (f.placeholder) inp.placeholder = f.placeholder;
          if (f.value != null) inp.value = f.value;
        }
        lab.appendChild(sp); lab.appendChild(inp);
        box.appendChild(lab);
        return inp;
      });
      const actions = document.createElement('div'); actions.className = 'dlg-actions';
      const cancel = document.createElement('button'); cancel.className = 'secondary'; cancel.textContent = 'Cancel';
      const ok = document.createElement('button'); ok.className = 'primary'; ok.textContent = okLabel;
      actions.appendChild(cancel); actions.appendChild(ok);
      box.appendChild(actions);
      overlay.appendChild(box);
      const done = (val) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(val); };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); done(isForm ? null : false); }
        else if (e.key === 'Enter' && isForm && e.target.tagName !== 'SELECT') { e.preventDefault(); ok.click(); }
      };
      overlay.addEventListener('click', (e) => { if (e.target === overlay) done(isForm ? null : false); });
      cancel.addEventListener('click', () => done(isForm ? null : false));
      ok.addEventListener('click', () => done(isForm ? inputs.map((i) => i.value) : true));
      document.addEventListener('keydown', onKey);
      document.body.appendChild(overlay);
      if (inputs.length) setTimeout(() => inputs[0].focus(), 0);
    });
  }

  /** Full-size viewer for the compact attachment thumbnails in user bubbles.
   *  Same overlay approach as inlineDialog (the webview sandbox has no allow-modals):
   *  click anywhere or press Escape to dismiss. */
  function showLightbox(src, name) {
    const overlay = document.createElement('div');
    overlay.className = 'lb-overlay';
    const img = document.createElement('img');
    img.src = src;
    img.alt = name || '';
    overlay.appendChild(img);
    if (name) {
      const cap = document.createElement('div');
      cap.className = 'lb-cap';
      cap.textContent = name;
      overlay.appendChild(cap);
    }
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    overlay.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
  }

  /** True unless a pinned (non-Auto) model's catalog entry says it cannot see images; Auto may
   *  still land on a vision model per attachment. Image attachments only — extracted PDF/doc
   *  text reaches any model. */
  function currentModelSupportsVision() {
    if (currentModel === 'auto') return true;
    const [p, ...rest] = currentModel.split('::');
    const m = state.catalog.find((x) => x.platform === p && x.modelId === rest.join('::'));
    return !!(m && m.supportsVision);
  }

  /** Warn (don't block) when an image was just attached but the pinned model can't see
   *  images — the FilePart still gets sent, the model just can't use it, so tell the
   *  user before they wonder why the model "didn't see" their screenshot. */
  function warnIfImageUnsupported(kind) {
    if (kind === 'image' && !currentModelSupportsVision()) {
      showComposerStatus(`${currentModel.split('::').pop()} can't see images — attach a PDF/doc instead, or switch to a vision model.`);
    }
  }

  /** Rasterize a scanned PDF (no text layer) into page images, in place on the pending
   *  attachment, so the send path carries readable images instead of raw PDF bytes that
   *  only Google forwards. Best-effort: on failure the attachment is left exactly as it
   *  arrived, preserving the existing raw-file behaviour. */
  async function renderScannedPdf(att) {
    const label = String(att.name ?? 'PDF').split('/').pop();
    showComposerStatus(`Reading ${label} — it has no text layer, converting pages to images…`);
    const { pages, total, error } = await renderPdfToPageImages(att.dataUrl);
    // The user may have removed the chip while we were rendering.
    if (!pendingAttachments.includes(att)) return;
    if (!pages.length) {
      showComposerStatus(`Couldn't read ${label}${error ? ` (${error})` : ''} — sending the raw file; only some models can read it.`);
      return;
    }
    att.pageImages = pages;
    renderChips();
    const truncated = total > pages.length
      ? ` (first ${pages.length} of ${total} pages — ${PDF_MAX_RENDER_PAGES}-page limit)`
      : '';
    showComposerStatus(`${label}: converted ${pages.length} page${pages.length > 1 ? 's' : ''} to images${truncated}. Use a vision-capable model to read it.`);
  }

  function updateReasoningAvailability() {
    let supports = false;
    if (currentModel !== 'auto') {
      const [p, ...rest] = currentModel.split('::');
      const m = state.catalog.find((x) => x.platform === p && x.modelId === rest.join('::'));
      supports = !!(m && m.supportsReasoning);
    } else {
      supports = true; // auto may land on a reasoning model
    }
    if (!supports) currentReasoning = 'off';
    // The segmented control lives inside the model picker popover — reflect value + disabled.
    modelPicker.setReasoning(currentReasoning, !supports);
  }

  // ---------- model picker ----------
  function rebuildModelPicker() {
    const options = getEnabledModelOptions();
    modelPicker.setOptions({ options, deprecated: state.deprecated || [], slow: state.slow || [] });
    // Sync the pill label to the current selection ('auto' → Auto, pinned → its label,
    // unknown pin → the bare model id).
    const hit = options.find((opt) => opt.value === currentModel);
    modelPicker.setValue(currentModel, hit ? hit.label : undefined);
    // A pinned model that fell out of the enabled set is kept and its unavailability surfaced,
    // not silently rewritten to 'auto' (which rerouted the turn to a different provider).
    if (currentModel !== 'auto' && !hit) {
      const bare = currentModel.split('::').slice(1).join('::') || currentModel;
      showComposerStatus(`${bare} is no longer in the enabled set — still pinned (Auto routing off). Re-pick or switch to Auto.`);
    }
    updateReasoningAvailability();
  }
  /** Every model the picker (and any other model dropdown) should offer: enabled on an
   *  active platform, or an enabled custom-endpoint model. Single source of truth so the
   *  chat-input picker and the "Others" tab utility-model selector never drift apart. */
  function getEnabledModelOptions() {
    const options = [];
    // Only providers the user has enabled (and the catalog hasn't disabled upstream)
    // count — an API key is NOT required to show a platform's models here. A checked
    // model on an unkeyed platform still appears so the user sees what they activated;
    // routing gives a clear "needs an API key" error if they pin it.
    const _disabledProviders = new Set(state.disabledProviders || []);
    const _remoteDisabled = new Set(state.remoteDisabledProviders || []);
    // Enabled platforms: toggled on, not disabled upstream, and keyless or keyed. A paid
    // platform without a key is left out here rather than failing at send time.
    const activePlatforms = new Set(
      (state.platforms || [])
        .filter((p) => !_disabledProviders.has(p.platform) && !_remoteDisabled.has(p.platform))
        .filter((p) => p.keyless || p.configured)
        .map((p) => p.platform),
    );
    const enabled = new Set(
      (state.fallback || [])
        .filter((e) => e.enabled && activePlatforms.has(e.platform))
        .map((e) => `${e.platform}::${e.modelId}`),
    );
    // Only models the user has actually enabled (checked on) are pickable here — a
    // model left off (or that autoEnableNew skipped) doesn't appear in this dropdown
    // at all. To route to one anyway, enable it first in Settings.
    (state.catalog || []).forEach((m) => {
      if (!activePlatforms.has(m.platform)) return;
      const value = `${m.platform}::${m.modelId}`;
      if (!enabled.has(value)) return;
      options.push({ value, label: m.displayName, group: platformDisplayName(m.platform, m.modelId), model: m, off: false });
    });
    // Custom endpoints: enabled models, grouped by endpoint.
    const customModels = (state.fallback || []).filter((e) => e.platform === 'custom' && e.enabled);
    customModels.forEach((e) => {
      const epId = e.modelId.split('::')[0];
      const ep = (state.customEndpoints || []).find((x) => x.id === epId);
      const upstreamId = e.modelId.split('::').slice(1).join('::');
      options.push({ value: `custom::${e.modelId}`, label: upstreamId, group: ep ? ep.name : 'Custom', model: { supportsReasoning: false } });
    });
    // Keep each provider's models contiguous (one header per provider): stable sort by each
    // group's FIRST occurrence, so provider order and in-group catalog order both survive.
    const groupOrder = new Map();
    let g = 0;
    for (const opt of options) if (!groupOrder.has(opt.group)) groupOrder.set(opt.group, g++);
    options.sort((a, b) => groupOrder.get(a.group) - groupOrder.get(b.group));
    return options;
  }

  // ---------- @ / / autocomplete ----------
  function updateAutocomplete() {
    const caret = input.selectionStart;
    const text = input.value.slice(0, caret);

    // Slash command: only when '/' starts the whole input.
    const slashMatch = /^\/([\w-]*)$/.exec(text);
    if (slashMatch) {
      acMode = 'slash'; acStart = 0;
      const q = slashMatch[1].toLowerCase();
      const items = getSlashCommands().filter((c) => c.name.startsWith(q))
        .map((c) => ({ label: '/' + c.name, insert: '/' + c.name + ' ', detail: c.detail, kind: 'slash' }));
      items.length ? renderAc(items) : closeAc();
      return;
    }

    // Mention: last '@' at start or after whitespace, no space between it and caret.
    const at = text.lastIndexOf('@');
    if (at !== -1 && (at === 0 || /\s/.test(text[at - 1])) && !/\s/.test(text.slice(at + 1))) {
      acMode = 'mention'; acStart = at;
      const q = text.slice(at + 1);
      const id = ++acQueryId;
      clearTimeout(acDebounce);
      acDebounce = setTimeout(() => send({ type: 'mentionQuery', queryId: id, query: q }), 150);
      return;
    }

    // /grep <pattern>: live search-as-you-type preview, same debounce as mentions.
    // Selecting a result opens the file instead of touching the textarea (the typed
    // pattern is left as-is so Enter still runs the full /grep for the chat reply).
    const grepMatch = /^\/grep\s+(.+)$/.exec(text);
    if (grepMatch) {
      acMode = 'grep'; acStart = 0;
      const q = grepMatch[1].trim();
      if (!q) { closeAc(); return; }
      const id = ++acQueryId;
      clearTimeout(acDebounce);
      acDebounce = setTimeout(() => send({ type: 'grepQuery', queryId: id, query: q }), 150);
      return;
    }
    closeAc();
  }

  function renderAc(items) {
    acItems = items; acIndex = 0;
    acPop.innerHTML = '';
    items.forEach((it, i) => {
      const row = document.createElement('div');
      row.className = 'ac-item' + (it.kind === 'slash' ? ' ac-slash' : '') + (i === 0 ? ' active' : '');
      // Slash items stack the name over its description, which is often a full sentence; their
      // label already starts with '/', so no icon.
      const icon = it.kind === 'folder' ? ICON.folder : it.kind === 'symbol' ? '◈' : it.kind === 'grep' ? ICON.search : ICON.file;
      row.innerHTML = it.kind === 'slash'
        ? `<span class="ac-text"><span class="ac-label"></span><span class="ac-detail muted"></span></span>`
        : `<span class="ac-icon">${icon}</span><span class="ac-label"></span><span class="ac-detail muted"></span>`;
      row.querySelector('.ac-label').textContent = it.label;
      row.querySelector('.ac-detail').textContent = it.detail || '';
      row.addEventListener('mousedown', (e) => { e.preventDefault(); acIndex = i; acceptAc(); });
      acPop.appendChild(row);
    });
    acPop.classList.remove('hidden');
  }

  function moveAc(delta) {
    if (!acItems.length) return;
    acIndex = (acIndex + delta + acItems.length) % acItems.length;
    [...acPop.children].forEach((c, i) => c.classList.toggle('active', i === acIndex));
    const active = acPop.children[acIndex];
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function acceptAc() {
    const it = acItems[acIndex];
    if (!it) { closeAc(); return; }
    if (it.kind === 'grep') {
      send({ type: 'openGrepResult', path: it.path, line: it.lineNumber });
      closeAc();
      return;
    }
    const caret = input.selectionStart;
    const before = input.value.slice(0, acStart);
    const after = input.value.slice(caret);
    const insert = it.kind === 'slash' ? it.insert : '@' + it.insert + ' ';
    input.value = before + insert + after;
    const pos = (before + insert).length;
    input.setSelectionRange(pos, pos);
    closeAc();
    input.focus();
    autoGrow();
  }

  function closeAc() { acPop.classList.add('hidden'); acMode = null; acItems = []; }

  // ---------- tool cards / notices ----------
  // Turn raw tool calls into a human-readable "what the agent is doing" line.

  // Back-to-back "Thought" merge state — see the reasoning branch of upsertTool below.
  // acc.text is the text of all SETTLED bursts folded into this block (never the live one),
  // acc.durMs their summed duration; the live burst's text/duration arrive per message.
  const thoughtAcc = new WeakMap<HTMLElement, { text: string; durMs: number }>();
  const mergeableThought = (n: Element | null): n is HTMLElement =>
    !!n && n.classList.contains('tm-reasoning') && !n.classList.contains('streaming');

  function upsertTool(t, msg) {
    if (msg.name === 'reasoning') {
      // A thought between two reads breaks the read-run: reset the pending group so the live
      // view matches the replay's flush-on-reasoning (only STRICTLY consecutive same-tool
      // calls group).
      t.pendingReadGroup = null;
      let block = t.tools.querySelector<HTMLElement>(`[data-tc~="${msg.toolCallId}"]`);
      if (!block && mergeableThought(t.tools.lastElementChild)) {
        // Back-to-back thinking bursts (segment id advanced with no tool card between) fold into
        // the settled row above instead of stacking "Thought, Thought, Thought" (2026-09-04):
        // re-key it to the new segment id and accumulate text/duration in thoughtAcc.
        block = t.tools.lastElementChild;
        const prev = thoughtAcc.get(block)
          || { text: (block.querySelector('.tm-reasoning-body')?.textContent || '').trim(), durMs: 0 };
        thoughtAcc.set(block, prev);
        block.dataset.tc = msg.toolCallId;
      }
      if (!block) {
        // Born live (streaming) so the block auto-opens and shows "Thinking…" while deltas arrive.
        block = buildReasoningBlock(msg.detail || '', msg.toolCallId, msg.state !== 'done');
        thoughtAcc.set(block, { text: '', durMs: 0 });
        t.tools.appendChild(block);
      } else {
        // A block can reach here already populated but untracked by thoughtAcc: `clearDraft`
        // (a streamed draft retracted into reasoning when a tool call revealed it was narration,
        // not the answer) builds one directly via buildReasoningBlock, bypassing upsertTool
        // entirely. Treating that as "empty" (the old `|| { text: '' }`) let the FIRST real
        // 'running'/'done' delta for the same toolCallId silently overwrite the retracted text —
        // live repro: "Thought for Ns" settles with the body thin or blank. Seed from the block's
        // current body ONCE (thoughtAcc.set, same idiom as the merge branch above) so later ticks
        // reuse the seed instead of re-reading — re-reading every tick would re-append text
        // already folded into a prior msg.detail buffer and duplicate it.
        let acc = thoughtAcc.get(block);
        if (!acc) {
          acc = { text: (block.querySelector('.tm-reasoning-body')?.textContent || '').trim(), durMs: 0 };
          thoughtAcc.set(block, acc);
        }
        const combined = acc.text ? `${acc.text}\n\n${msg.detail || ''}` : (msg.detail || '');
        const totalDur = msg.state === 'done' ? acc.durMs + (msg.durationMs || 0) : acc.durMs;
        if (msg.state === 'done') thoughtAcc.set(block, { text: combined, durMs: totalDur });
        updateReasoningBlock(block, combined, msg.state === 'done', totalDur || undefined);
        // Reasoning resumed after a tool call in between — re-append (moves the EXISTING node,
        // doesn't clone) so the block floats to the end of the flow, after that tool card, instead
        // of staying pinned at wherever it first appeared while newer tool cards pile up after it.
        t.tools.appendChild(block);
      }
      scrollDown();
      return;
    }
    // Grouped reads: consecutive same-tool calls collapse into one row. toolMsgs is refreshed on
    // every message, so the live group is built from the same data a static replay would use.
    t.toolMsgs.set(msg.toolCallId, { name: msg.name, args: msg.args, state: msg.state, durationMs: msg.durationMs });
    const existingEl = t.tools.querySelector(`[data-tc~="${msg.toolCallId}"]`);

    if (existingEl && existingEl.classList.contains('tm-tool-group-target')) {
      // An item inside an already-rendered group settled (or is still running) — rebuild the
      // whole group from the cache rather than hand-patching one span and recomputing an
      // aggregate status separately; one code path (buildToolGroupRow) is the only thing that
      // decides what a group looks like, live or replayed.
      const groupEl = existingEl.closest('.tm-tool-group');
      const callIds = Array.from(groupEl.querySelectorAll('.tm-tool-group-target')).flatMap((el) => (el.dataset.tc || '').split(' ').filter(Boolean));
      const items = callIds.map((id) => ({ toolCallId: id, ...t.toolMsgs.get(id) }));
      const freshGroup = buildToolGroupRow(items);
      groupEl.replaceWith(freshGroup);
      if (t.pendingReadGroup && t.pendingReadGroup.el === groupEl) t.pendingReadGroup.el = freshGroup;
      scrollDown();
      return;
    }

    if (!existingEl && GROUPABLE_TOOL_NAMES.has(msg.name) && t.pendingReadGroup && t.pendingReadGroup.name === msg.name) {
      // A second (or third, ...) consecutive same-tool call extends the run already open.
      t.pendingReadGroup.callIds.push(msg.toolCallId);
      const items = t.pendingReadGroup.callIds.map((id) => ({ toolCallId: id, ...t.toolMsgs.get(id) }));
      const freshGroup = buildToolGroupRow(items);
      t.pendingReadGroup.el.replaceWith(freshGroup);
      t.pendingReadGroup.el = freshGroup;
      scrollDown();
      return;
    }

    if (!existingEl && GROUPABLE_TOOL_NAMES.has(msg.name)) {
      // First call of a brand-new run renders immediately as a 1-item group row — the design
      // artifact's plain "✓ Read x.tsx · 0.1s" glyph+verb+targets line has no separate "lone
      // card" variant, so a read that never gets a sibling to group with must not fall back to
      // the boxed .tm-tool-card treatment just because grouping hasn't "paid off" yet.
      const items = [{ toolCallId: msg.toolCallId, ...t.toolMsgs.get(msg.toolCallId) }];
      const groupRow = buildToolGroupRow(items);
      t.tools.appendChild(groupRow);
      t.pendingReadGroup = { name: msg.name, el: groupRow, callIds: [msg.toolCallId] };
      scrollDown();
      return;
    }

    // A genuinely new NON-groupable call breaks whatever run was open (an edit/write/command
    // between two reads breaks the "consecutive" requirement). Groupable calls never reach
    // here — new ones return above, updates to an existing one are handled by the
    // `.tm-tool-group-target` branch above — so this can reset unconditionally.
    if (!existingEl) t.pendingReadGroup = null;

    // Live command output: runCommand reports its rolling tail on 'running' updates. Update ONLY
    // the output body — the header (title/hint/duration) was rendered by the first running event
    // and re-deriving it from a mid-stream tail would flicker the hint every tick.
    const liveOutput = msg.state === 'running' && typeof msg.detail === 'string' && msg.name === 'runCommand';
    if (liveOutput) {
      const liveCard = t.tools.querySelector(`[data-tc~="${msg.toolCallId}"]`);
      if (liveCard && !liveCard.classList.contains('tm-tool-group-target')) {
        let pre = liveCard.querySelector('.tm-tool-card-output');
        if (!pre) {
          const body = liveCard.querySelector('.tm-tool-card-body');
          if (body) { body.innerHTML = '<pre class="tm-tool-card-output"></pre>'; pre = body.querySelector('.tm-tool-card-output'); }
        }
        if (pre) {
          pre.textContent = msg.detail;
          liveCard.classList.add('has-body');
          const tgl = liveCard.querySelector('.tm-tool-card-toggle');
          if (tgl) { tgl.disabled = false; tgl.setAttribute('aria-expanded', String(liveCard.classList.contains('open'))); }
          // Auto-open while the command runs so the tail is actually visible — unless the user
          // already touched the disclosure (dataset.userToggled survives across ticks).
          if (!liveCard.dataset.userToggled) {
            liveCard.classList.add('open');
            liveCard.dataset.autoOpen = '1';
            if (tgl) tgl.setAttribute('aria-expanded', 'true');
          }
        }
        scrollDown();
        return;
      }
      // No card yet (first tick beat the running event) — fall through to normal creation.
    }

    const { title, hint } = toolLabel(msg.name, msg.args, msg.detail, msg.state);
    let card = t.tools.querySelector(`[data-tc~="${msg.toolCallId}"]`);
    if (!card) {
      // Create AI Elements-style tool card structure
      card = document.createElement('div');
      card.className = 'tm-tool-card';
      card.dataset.tc = msg.toolCallId;

      const header = createToolHeader(title, hint || '', msg.state);

      // The header button controls the complete output region in live and replay views.
      const body = document.createElement('div');
      body.className = 'tm-tool-card-body';
      body.id = toolDisclosureId();
      body.innerHTML = `<pre class="tm-tool-card-output"></pre>`;

      card.appendChild(header);
      card.appendChild(body);
      t.tools.appendChild(card);
    }

    // Update AI Elements header. The leading slot is the STATE glyph (spinner / green ✓ / red
    // ✗) — the same tick every row in the timeline carries, from toolStateGlyph(), so the live
    // card can't drift from what buildToolCard renders on replay.
    const iconEl = card.querySelector('.tm-tool-card-icon');
    if (iconEl) { iconEl.textContent = ''; iconEl.appendChild(toolStateGlyph(msg.state)); }
    card.querySelector('.tm-tool-card-title').textContent = title;
    const hintEl = card.querySelector('.tm-tool-card-hint');
    if (hintEl) hintEl.textContent = hint || '';
    
    // No text state badge — state is conveyed by colour alone (the icon and the card's own
    // left rail recolor per state, driven by the `tm-tool-card ${state}` class set below).
    // "· 0.4s" beside the icon (docs/UI_POLISH_TOOL_REASONING_2026-09-02.md item 3) —
    // only once settled; durationMs is absent while running.
    const durEl = card.querySelector('.tm-tool-card-duration');
    if (durEl) {
      durEl.textContent = msg.durationMs && (msg.state === 'done' || msg.state === 'error')
        ? `· ${fmtToolDuration(msg.durationMs)}` : '';
    }
    
    // State class on card for styling
    const isValidation = msg.name === 'runCommand' && /\b(tsc|eslint|prettier|lint|typecheck|check|jest|vitest|mocha|pytest|go\s+test|cargo\s+(check|test)|npm\s+test|yarn\s+test|pnpm\s+test)\b/.test(
      String(msg.args && typeof msg.args === 'object' ? (msg.args.command ?? JSON.stringify(msg.args)) : msg.args || '')
    );
    const wasOpen = card.classList.contains('open');
    let cls = `tm-tool-card ${msg.state}`;
    if (isValidation) cls += ' validation';
    card.className = cls;
    card.dataset.tc = msg.toolCallId;
    
    const body = card.querySelector('.tm-tool-card-body');
    const pre = card.querySelector('.tm-tool-card-output');
    const isEdit = msg.name === 'editFile' || msg.name === 'writeFile' || msg.name === 'createFile';
    const editArgs = isEdit && msg.args && typeof msg.args === 'object' ? msg.args : null;
    
    let hasBody = false;
    const editDiff = isEdit ? editDiffArgs(editArgs) : null;
    if (editDiff) {
      // Threshold-gated unified diff (same builder the static card uses — live == replay).
      body.replaceChildren(buildEditDiff(editDiff.before, editDiff.after, editDiff.path));
      hasBody = true;
    } else if (msg.detail) {
      const output = pre || document.createElement('pre');
      body.replaceChildren(output);
      output.className = 'tm-tool-card-output';
      output.textContent = msg.detail;
      hasBody = true;
    } else {
      body.replaceChildren();
    }
    // Collapsed by default — the chip (icon + verb title + hint) summarises the step; the user
    // clicks the row to expand details. Only reveal the expand chevron when there's a body. We do
    // NOT auto-open here, so a step with output stays a tidy one-liner until the user opts in.
    // (card.className was just reset above, so toggle has-body onto the fresh class list.)
    card.classList.toggle('has-body', hasBody);
    const toggle = card.querySelector<HTMLButtonElement>('.tm-tool-card-toggle');
    toggle.setAttribute('aria-controls', body.id);
    toggle.disabled = !hasBody;
    // A card the live-output branch auto-opened collapses again on settle unless the user
    // touched the disclosure themselves — live preview, tidy result.
    const autoOpened = card.dataset.autoOpen === '1' && card.dataset.userToggled !== '1';
    if (card.dataset.autoOpen) delete card.dataset.autoOpen;
    if (!hasBody) {
      card.classList.remove('open');
      toggle.setAttribute('aria-expanded', 'false');
    } else if (wasOpen && !autoOpened) {
      card.classList.add('open');
    }
    
    // Add progress bar for running tools
    const existingProgress = card.querySelector('.tm-tool-card-progress');
    if (msg.state === 'running' && !existingProgress) {
      const progress = document.createElement('div');
      progress.className = 'tm-tool-card-progress';
      progress.innerHTML = '<div class="tm-tool-card-progress-bar"></div>';
      card.insertBefore(progress, body);
    } else if (msg.state !== 'running' && existingProgress) {
      existingProgress.remove();
    }
    
    // Errors open themselves once — matching AI Elements' output-error default (see
    // docs/UI_POLISH_TOOL_REASONING_2026-09-02.md item 7) — but only the FIRST time a call
    // lands in 'error', so a user who deliberately collapses it isn't fought back open on
    // every subsequent upsert for the same toolCallId (e.g. a later unrelated re-render).
    if (msg.state === 'error' && hasBody && !card.dataset.errorAutoOpened) {
      card.dataset.errorAutoOpened = '1';
      card.classList.add('open');
    }
    // An applied edit opens itself too (same one-time rule): it is the one step that changed
    // the user's code, and a diff behind a click is a change they never actually saw. Mirrors
    // buildToolCard's static path so a replayed session shows exactly what the live one did.
    if (isEdit && hasBody && msg.state !== 'running' && !card.dataset.editAutoOpened) {
      card.dataset.editAutoOpened = '1';
      card.classList.add('open');
    }
    toggle.setAttribute('aria-expanded', String(card.classList.contains('open')));
    
    // A native button supplies Enter/Space activation without making Retry/Cancel nested controls.
    if (!toggle.hasAttribute('data-has-handler')) {
      toggle.setAttribute('data-has-handler', 'true');
      toggle.addEventListener('click', () => {
        card.dataset.userToggled = '1';
        const open = card.classList.toggle('open');
        toggle.setAttribute('aria-expanded', String(open));
      });
    }
    
    // Validation result: add pass/fail attribute when done so CSS can colour it
    if (isValidation && msg.state === 'done') {
      const exitMatch = String(msg.detail || '').match(/exit\s*(?:code\s*)?(\d+)/i);
      const failed = exitMatch ? exitMatch[1] !== '0' : /error|fail/i.test(String(msg.detail || ''));
      card.setAttribute('data-val-result', failed ? 'fail' : 'pass');
    }
    scrollDown();
  }

  /** Build a simple before/after diff fragment for inline edit display. */
  // ---------- settings panel ----------
  let settingsOpen = false;
  // Custom-endpoint model discovery: epId -> { loading?, models?: string[], error?: string }.
  // Populated by the 'customEndpointModels' host reply; read while rendering each endpoint card.
  const fetchedEndpointModels = new Map();
  function toggleSettings() {
    modelPicker.close();
    closeAc();
    settingsOpen = !settingsOpen;
    settingsEl.classList.toggle('active', settingsOpen);
    thread.classList.toggle('hidden', settingsOpen);
    composer.classList.toggle('hidden', settingsOpen);
    if (settingsOpen && announcementsOpen) toggleAnnouncements(false);
    if (settingsOpen) renderSettings();
  }

  let settingsTab = 'providers';
  // Which provider cards are expanded — preserved across re-renders so toggling
  // a model checkbox / setting a key (which pushes a fresh config) doesn't
  // collapse the card the user is working in.
  const expandedProviders = new Set();
  let settingsContentEl = null;
  let mcpResultsEl = null;
  let mcpSearchId = 0;
  let mcpSearchTimer;
  // MCP Add/Edit form state: null = closed, '' = new server, or the name being edited.
  let mcpFormOpenFor = null;
  /** Browsable skills from the configured catalog; null until the first load returns. */
  let skillCatalog = null;
  let skillResultsEl = null;
  let skillSearchId = 0;
  let skillSearchTimer = null;
  /** Add-custom-endpoint form: fill fields → "Save & fetch models" → tick models → add. `phase`
   *  picks the half on screen; `endpointId` is matched by name in the next config push, since
   *  addCustomEndpoint has no reply of its own. */
  let cfForm = null; // null = closed, else { name, url, type, key, phase, error, endpointId, models }
  const CF_TAGS = [
    { id: 'coding', label: 'Coder' },
    { id: 'planner', label: 'Planner' },
    { id: 'reasoner', label: 'Reasoner' },
    { id: 'vision', label: 'Vision' },
  ];
  function renderSettings() {
    settingsEl.innerHTML = '';
    const bar = document.createElement('div');
    bar.className = 'settings-bar';
    bar.innerHTML = '<b>Settings</b>';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'ghost-btn';
    back.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg><span>Back to chat</span>';
    back.addEventListener('click', toggleSettings);
    bar.appendChild(back);
    settingsEl.append(bar);

    // Filter box for the current tab (providers/models or MCP servers). It lives INSIDE the
    // content column (appended below, after the layout is built), not above the whole panel:
    // it only ever filters that column's list, so spanning the nav as well implied it searched
    // the tabs too — and it now sizes to the list it actually filters.
    const search = document.createElement('input');
    search.type = 'text';
    search.className = 'settings-search';
    search.placeholder = settingsTab === 'mcp' ? 'Search MCP servers…' : 'Search providers & models…';
    search.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      settingsContentEl.querySelectorAll('.provider-card, .mcp-server, .registry-card2').forEach((el) => {
        el.style.display = !q || el.textContent.toLowerCase().includes(q) ? '' : 'none';
      });
    });

    const layout = document.createElement('div');
    layout.className = 'settings-layout';
    const nav = document.createElement('div');
    nav.className = 'settings-nav';
    // Icon + label per tab (the label alone made the nav read as a plain link list).
    const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    [
      ['providers', 'Providers', svg('<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>')],
      ['mcp', 'MCP', svg('<circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9v3a3 3 0 0 1-3 3H9"/>')],
      ['skills', 'Skills', svg('<path d="M12 2l2.4 6.9L21 9.3l-5 4.4L17.6 21 12 17.3 6.4 21 8 13.7l-5-4.4 6.6-.4z"/>')],
      ['usage', 'Usage', svg('<line x1="6" y1="20" x2="6" y2="14"/><line x1="12" y1="20" x2="12" y2="8"/><line x1="18" y1="20" x2="18" y2="11"/>')],
      ['others', 'Others', svg('<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>')],
    ].forEach(([tab, label, icon]) => {
      const b = document.createElement('button');
      b.className = 'nav-item' + (settingsTab === tab ? ' active' : '');
      b.innerHTML = `${icon}<span>${label}</span>`;
      b.addEventListener('click', () => { settingsTab = tab; renderSettings(); });
      nav.appendChild(b);
    });
    settingsContentEl = document.createElement('div');
    settingsContentEl.className = 'settings-content';
    // Only the list-shaped tabs have anything to filter; Usage/Others are single forms.
    if (settingsTab === 'providers' || settingsTab === 'mcp') settingsContentEl.appendChild(search);
    layout.appendChild(nav);
    layout.appendChild(settingsContentEl);
    settingsEl.append(layout);

    if (settingsTab === 'providers') renderProviders();
    else if (settingsTab === 'mcp') renderMcpSection();
    else if (settingsTab === 'skills') renderSkillsSection();
    else if (settingsTab === 'usage') renderUsageSection();
    else renderOthersSection();
  }

  /** A settings row whose value is a model picked from `getEnabledModelOptions()` (plus Auto),
   *  used for settings backed by a live model dropdown rather than a generic text field. */
  function buildModelSelectRow(label, desc, currentValue, onChange) {
    const row = el('div', 'setting-row');
    const left = el('div', 'setting-left');
    const lbl = el('div', 'setting-label');
    lbl.textContent = label;
    const dsc = el('div', 'setting-desc');
    dsc.textContent = desc;
    left.append(lbl, dsc);
    row.append(left);

    const sel = document.createElement('select');
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto'; autoOpt.textContent = 'Auto';
    sel.appendChild(autoOpt);
    let lastGroup = null;
    getEnabledModelOptions().forEach((opt) => {
      if (opt.group !== lastGroup) {
        lastGroup = opt.group;
        const g = document.createElement('optgroup');
        g.label = opt.group;
        g.dataset.group = opt.group;
        sel.appendChild(g);
      }
      const o = document.createElement('option');
      o.value = opt.value; o.textContent = opt.label;
      sel.querySelector(`optgroup[data-group="${CSS.escape(opt.group)}"]`).appendChild(o);
    });
    sel.value = currentValue || 'auto';
    sel.addEventListener('change', () => onChange(sel.value));
    row.append(sel);
    return row;
  }

  /** Full settings browser — "Others" tab. */
  function renderOthersSection() {
    const wrap = el('div', 'others-section');
    const header = el('div', 'others-title');
    header.textContent = 'All extension settings';
    const desc = el('div', 'others-desc');
    desc.textContent = 'Configure TierMux extension settings. Changes take effect immediately.';
    wrap.append(header, desc);

    // Utility model + Completions model: dedicated rows (not part of SETTINGS_META) because
    // they need a live dropdown of enabled models, not a text box.
    wrap.append(buildModelSelectRow(
      'Utility model',
      'Model used for short utility tasks: chat titles and commit-message generation. Auto prefers a strong keyless model.',
      state.utilityModel,
      (value) => send({ type: 'setUtilityModel', model: value }),
    ));
    wrap.append(buildModelSelectRow(
      'Completions model',
      'Model used for inline (ghost-text) completions. Auto uses a fast enabled model.',
      state.completionsModel,
      (value) => send({ type: 'setCompletionsModel', model: value }),
    ));

    // Keybinding for "Add Selection to Chat": VS Code doesn't let extensions register
    // keybindings at runtime, so this hands off to VS Code's own Keyboard Shortcuts editor
    // (pre-filtered to our command), which already knows the right modifier per OS.
    const kbRow = el('div', 'setting-row');
    const kbLeft = el('div', 'setting-left');
    const kbLbl = el('div', 'setting-label');
    kbLbl.textContent = 'Add Selection to Chat shortcut';
    const kbDsc = el('div', 'setting-desc');
    kbDsc.textContent = 'Default: Cmd+L (Mac) / Ctrl+L (Windows/Linux) with a selection active. Click to change it for your OS.';
    kbLeft.append(kbLbl, kbDsc);
    kbRow.append(kbLeft);
    const kbBtn = document.createElement('button');
    kbBtn.className = 'secondary';
    kbBtn.textContent = 'Change Shortcut';
    kbBtn.addEventListener('click', () => {
      send({ type: 'openKeybinding', command: 'tiermux.addSelectionToChat' });
    });
    kbRow.append(kbBtn);
    wrap.append(kbRow);

    const settings = state.settings || {};
    const settingsMeta = state.settingsMeta || [];

    // Group into a Map first so each section header renders exactly once regardless of the
    // source order, and dot-less keys share one "Advanced" bucket.
    const groups = new Map();
    for (const meta of settingsMeta) {
      const section = meta.key.includes('.') ? meta.key.split('.')[0] : 'advanced';
      if (!groups.has(section)) groups.set(section, []);
      groups.get(section).push(meta);
    }

    for (const [section, metas] of groups) {
      const sg = el('div', 'setting-group');
      sg.textContent = section.charAt(0).toUpperCase() + section.slice(1);
      wrap.append(sg);

      for (const meta of metas) {
        const value = settings[meta.key] !== undefined ? settings[meta.key] : defaultFor(meta);
        const row = el('div', 'setting-row');

        const left = el('div', 'setting-left');
        const lbl = el('div', 'setting-label');
        lbl.textContent = meta.label;
        const dsc = el('div', 'setting-desc');
        dsc.textContent = meta.desc;
        left.append(lbl, dsc);
        row.append(left);

        if (meta.type === 'boolean') {
          const sw = renderToggle(value, (checked) => {
            send({ type: 'setExtensionSetting', key: meta.key, value: checked });
          });
          row.append(sw);
        } else if (meta.type === 'enum') {
          const sel = document.createElement('select');
          (meta.enum || []).forEach((opt) => {
            const o = document.createElement('option');
            o.value = opt; o.textContent = opt;
            if (opt === value) o.selected = true;
            sel.appendChild(o);
          });
          sel.addEventListener('change', () => {
            send({ type: 'setExtensionSetting', key: meta.key, value: sel.value });
          });
          row.append(sel);
        } else if (meta.type === 'number') {
          const inp = document.createElement('input');
          inp.type = 'number';
          inp.value = String(value ?? 0);
          if (meta.min !== undefined) inp.min = String(meta.min);
          if (meta.max !== undefined) inp.max = String(meta.max);
          if (meta.step !== undefined) inp.step = String(meta.step);
          // Debounced save on blur + immediate preview on input
          let saveTimer;
          inp.addEventListener('input', () => {
            clearTimeout(saveTimer);
            saveTimer = setTimeout(() => {
              const v = inp.value === '' ? 0 : Number(inp.value);
              send({ type: 'setExtensionSetting', key: meta.key, value: v });
            }, 400);
          });
          inp.addEventListener('blur', () => {
            clearTimeout(saveTimer);
            const v = inp.value === '' ? 0 : Number(inp.value);
            send({ type: 'setExtensionSetting', key: meta.key, value: v });
          });
          row.append(inp);
        } else { // string
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.value = String(value ?? '');
          let saveTimer;
          inp.addEventListener('input', () => {
            clearTimeout(saveTimer);
            saveTimer = setTimeout(() => {
              send({ type: 'setExtensionSetting', key: meta.key, value: inp.value });
            }, 400);
          });
          inp.addEventListener('blur', () => {
            clearTimeout(saveTimer);
            send({ type: 'setExtensionSetting', key: meta.key, value: inp.value });
          });
          row.append(inp);
        }
        wrap.append(row);
      }
    }
    settingsContentEl.appendChild(wrap);
  }

  function el(tag, cls) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  }

  function defaultFor(meta) {
    if (meta.type === 'boolean') return false;
    if (meta.type === 'number') return 0;
    return '';
  }

  function renderToggle(checked, onChange) {
    const label = document.createElement('label');
    label.className = 'prov-switch';
    label.style.marginLeft = '8px';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!checked;
    cb.addEventListener('change', () => onChange(cb.checked));
    const track = document.createElement('span');
    track.className = 'sw-track';
    const thumb = document.createElement('span');
    thumb.className = 'sw-thumb';
    track.appendChild(thumb);
    label.append(cb, track);
    return label;
  }

  // "Usage" tab: lifetime token/request/savings totals (persisted across
  // reloads) plus retrieval-quality diagnostics. Its own top-level nav tab so
  // it's reachable directly from the settings nav and from the footer's
  // click-through (see goToUsageSettings).
  function renderUsageSection() {
    const usageWrap = document.createElement('div');
    usageWrap.className = 'usage-data-section';
    usageWrap.id = 'usage-data-section';
    // One quiet intro line, no bold "Usage data" heading above it — the nav tab already says
    // Usage, so a second title just repeated it.
    const usageDesc = document.createElement('div');
    usageDesc.className = 'set-desc';
    usageDesc.textContent = 'Lifetime usage, tracked locally — cleared only when you ask.';
    const usageStats = document.createElement('div');
    usageStats.className = 'usage-stats';
    usageStats.id = 'usage-stats-card';
    const usageClear = document.createElement('button');
    usageClear.className = 'danger-btn';
    usageClear.id = 'usage-clear-btn';
    usageClear.textContent = 'Clear usage data';
    usageClear.title = 'Reset the lifetime token and $ saved counters. This cannot be undone.';
    usageClear.addEventListener('click', () => {
      // Confirmation happens on the extension host (see the clearUsage handler) —
      // window.confirm() is blocked inside VS Code webviews, so it must NOT be used here.
      usageClear.disabled = true;
      usageClear.textContent = 'Clearing…';
      send({ type: 'clearUsage' });
    });
    usageWrap.append(usageDesc, usageStats, usageClear);
    settingsContentEl.appendChild(usageWrap);
    // Card was just built; populate it from the last known lifetime values
    // (the `config`/`usageTotals` messages update this same cache, so re-rendering
    // the tab while the user has it open still shows fresh numbers).
    renderUsageStatsCard();
  }

  /** The inline "add custom endpoint" form (see cfForm). Rebuilt from `cfForm` on every
   *  render — field edits write straight back into that object, so a re-render (a config push
   *  landing mid-typing, say) never loses what was typed. */
  function buildCustomEndpointForm() {
    const form = el('div', 'custom-form');

    const field = (labelHtml, input) => {
      const f = el('div', 'cf-field');
      const lab = document.createElement('label');
      lab.innerHTML = labelHtml;
      f.append(lab, input);
      return f;
    };
    const textInput = (value, placeholder, onInput, type) => {
      const i = document.createElement('input');
      i.type = type || 'text';
      i.value = value || '';
      i.placeholder = placeholder;
      i.addEventListener('input', () => onInput(i.value));
      return i;
    };

    form.appendChild(field('Name', textInput(cfForm.name, 'e.g. My local vLLM', (v) => { cfForm.name = v; })));
    form.appendChild(field('Base URL', textInput(cfForm.url, 'https://api.example.com/v1', (v) => { cfForm.url = v; })));

    // Protocol — three real wire protocols; the pick decides which provider class sends the
    // request (resolveProvider in src/providers/index.ts), not just a label.
    const typeField = el('div', 'cf-field');
    const typeLabel = document.createElement('label');
    typeLabel.textContent = 'Type';
    const cards = el('div', 'cf-type-cards');
    cards.setAttribute('role', 'radiogroup');
    cards.setAttribute('aria-label', 'Endpoint type');
    [
      {
        id: 'openai-chat', name: 'OpenAI-style', tag: 'Most common',
        desc: 'Works with OpenAI itself, and almost every OpenAI-compatible gateway or local runtime — Ollama, LM Studio, vLLM, OpenRouter.',
        icon: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
      },
      {
        id: 'openai-responses', name: 'OpenAI-style (newer)', tag: '',
        desc: "For endpoints that only speak OpenAI's newer Responses format, not the classic chat format above.",
        icon: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
      },
      {
        id: 'anthropic-messages', name: 'Anthropic-style', tag: '',
        desc: 'For Claude-compatible endpoints — uses a different key header than the two options above.',
        icon: '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>',
      },
    ].forEach((t) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'cf-type-card' + (cfForm.type === t.id ? ' active' : '');
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', cfForm.type === t.id ? 'true' : 'false');
      card.innerHTML = `
        <span class="cti"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${t.icon}</svg></span>
        <span class="ctb">
          <span class="ctname">${escapeHtml(t.name)}${t.tag ? `<span class="cttag">${escapeHtml(t.tag)}</span>` : ''}</span>
          <span class="ctdesc">${escapeHtml(t.desc)}</span>
        </span>
        <span class="ctr"></span>`;
      card.addEventListener('click', () => { cfForm.type = t.id; renderSettings(); });
      cards.appendChild(card);
    });
    typeField.append(typeLabel, cards);
    form.appendChild(typeField);

    form.appendChild(field(
      'API Key <span class="cf-label-note">(optional — leave blank for keyless)</span>',
      textInput(cfForm.key, 'Paste key here', (v) => { cfForm.key = v; }, 'password'),
    ));

    const fetching = cfForm.phase === 'fetching';
    const fetchBtn = document.createElement('button');
    fetchBtn.type = 'button';
    fetchBtn.className = 'cf-fetch-btn' + (fetching ? ' loading' : '');
    fetchBtn.disabled = fetching;
    fetchBtn.innerHTML = `<i class="cf-fetch-ring"></i><span>${fetching ? 'Fetching…' : 'Save &amp; fetch models'}</span>`;
    fetchBtn.addEventListener('click', () => {
      const name = (cfForm.name || '').trim();
      const url = (cfForm.url || '').trim();
      if (!name) { cfForm.error = 'Give the endpoint a name.'; renderSettings(); return; }
      if (!/^https?:\/\/.+/i.test(url)) { cfForm.error = 'Base URL must start with http:// or https://'; renderSettings(); return; }
      cfForm.error = '';
      cfForm.phase = 'fetching';
      cfForm.pendingName = name;
      // The host has no reply for addCustomEndpoint — the created endpoint is picked up from
      // the next config push by matching this name (see the config handler).
      send({ type: 'addCustomEndpoint', name, baseUrl: url, endpointType: cfForm.type });
      renderSettings();
    });
    form.appendChild(fetchBtn);

    if (cfForm.error) {
      const err = el('div', 'cf-error');
      err.textContent = cfForm.error;
      form.appendChild(err);
    }

    if (cfForm.phase === 'models') {
      form.appendChild(buildCustomEndpointModelList());
    }
    return form;
  }

  /** The "Models found" half of the add-endpoint form: every id the endpoint reported, each
   *  with role tags. A fetched model is just an id string — nothing in a /models response says
   *  what it is good at — so the tags are the user's answer to that, and routing reads them
   *  the same way it reads a catalog model's own tags. */
  function buildCustomEndpointModelList() {
    const wrap = el('div', 'cf-models');
    const selected = cfForm.models.filter((m) => m.selected).length;

    const head = el('div', 'cf-models-head');
    const title = el('span', 'cfmh-title');
    title.textContent = 'Models found';
    const count = el('span', 'cfmh-count');
    count.textContent = `${selected} of ${cfForm.models.length} selected`;
    head.append(title, count);
    wrap.appendChild(head);

    const note = el('div', 'cf-models-note');
    note.textContent = "A custom endpoint doesn't tell us what each model is good at — tag any that apply so routing can use them.";
    wrap.appendChild(note);

    if (!cfForm.models.length) {
      const empty = el('div', 'muted');
      empty.textContent = 'The endpoint returned no models. You can still add model IDs by hand after saving.';
      wrap.appendChild(empty);
    }

    const list = el('div', 'cf-models-list');
    cfForm.models.forEach((m) => {
      const row = el('div', 'cf-model-row');
      const main = document.createElement('label');
      main.className = 'cf-model-main';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = m.selected;
      cb.addEventListener('change', () => { m.selected = cb.checked; renderSettings(); });
      const name = document.createElement('span');
      name.textContent = m.id;
      main.append(cb, name);
      row.appendChild(main);

      const tags = el('div', 'cf-model-tags');
      CF_TAGS.forEach((t) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'cf-tag' + (m.tags.includes(t.id) ? ' on' : '');
        chip.textContent = t.label;
        chip.addEventListener('click', () => {
          const i = m.tags.indexOf(t.id);
          if (i >= 0) m.tags.splice(i, 1); else m.tags.push(t.id);
          chip.classList.toggle('on');
        });
        tags.appendChild(chip);
      });
      row.appendChild(tags);
      list.appendChild(row);
    });
    wrap.appendChild(list);

    const actions = el('div', 'cf-actions-row');
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'cf-save-btn';
    saveBtn.textContent = 'Add selected models';
    saveBtn.disabled = selected === 0;
    saveBtn.addEventListener('click', () => {
      cfForm.models.filter((m) => m.selected).forEach((m) => {
        send({
          type: 'addCustomModel',
          endpointId: cfForm.endpointId,
          modelId: m.id,
          tags: m.tags.slice(),
          // The two tags that map onto a real capability boolean also set it, so routing's
          // hard gates (vision turns, reasoning effort) agree with what the user ticked.
          supportsVision: m.tags.includes('vision') || undefined,
          supportsReasoning: m.tags.includes('reasoner') || undefined,
        });
      });
      cfForm = null;
      renderSettings();
    });
    const toggleAll = document.createElement('button');
    toggleAll.type = 'button';
    toggleAll.className = 'cf-ghost-btn';
    const allOn = selected === cfForm.models.length && cfForm.models.length > 0;
    toggleAll.textContent = allOn ? 'Deselect all' : 'Select all';
    toggleAll.addEventListener('click', () => {
      cfForm.models.forEach((m) => { m.selected = !allOn; });
      renderSettings();
    });
    actions.append(saveBtn, toggleAll);
    wrap.appendChild(actions);
    return wrap;
  }

  function renderProviders() {
    const hint = document.createElement('div');
    hint.className = 'muted';
    hint.style.marginBottom = '8px';
    hint.textContent = 'Click a provider to edit its endpoint and enable models. Set a per-model API key on each model row. Enabled providers are listed first.';
    settingsContentEl.appendChild(hint);

    const cat = {};
    state.catalog.forEach((m) => { cat[m.platform + '::' + m.modelId] = m; });
    const modelsByPlatform = {};
    state.fallback.forEach((e) => { (modelsByPlatform[e.platform] = modelsByPlatform[e.platform] || []).push(e); });
    const entries = state.fallback.slice();

    // Changing routing config while an agent is mid-run can strand it on a disabled
    // model/provider — so any toggle here cancels the active turn first.
    const stopIfBusy = () => {
      if (busy) send({ type: 'cancel', requestId: 'current', sessionId: viewedSessionId });
    };

    // Global master toggle — flip every provider's on/off switch at once (same
    // mechanism as each provider card's switch, just applied to all of them).
    // Disabling all providers mid-run strands the active agent on dead routing, so
    // when an LLM is actively working we also cancel the running turn.
    const remoteDisabledSet = new Set(state.remoteDisabledProviders || []);
    const toggleablePlatforms = state.platforms.filter((p) => p.platform !== 'custom' && !remoteDisabledSet.has(p.platform));
    const disabledSet = new Set(state.disabledProviders || []);
    const allProvidersOn = toggleablePlatforms.length > 0 && toggleablePlatforms.every((p) => !disabledSet.has(p.platform));
    const anyProviderOn = toggleablePlatforms.some((p) => !disabledSet.has(p.platform));
    const allBar = document.createElement('div');
    allBar.className = 'pm-all-bar';
    const allText = document.createElement('span');
    allText.className = 'pm-all-text';
    allText.textContent = 'All providers';
    const allLabel = document.createElement('label');
    allLabel.className = 'prov-switch';
    allLabel.title = 'Enable or disable every provider at once';
    const allCb = document.createElement('input');
    allCb.type = 'checkbox';
    allCb.checked = allProvidersOn;
    allCb.indeterminate = !allProvidersOn && anyProviderOn;
    const allTrack = document.createElement('span');
    allTrack.className = 'sw-track';
    const allThumb = document.createElement('span');
    allThumb.className = 'sw-thumb';
    allTrack.appendChild(allThumb);
    allLabel.appendChild(allCb);
    allLabel.appendChild(allTrack);
    allBar.appendChild(allText);
    allBar.appendChild(allLabel);
    allCb.addEventListener('change', () => {
      const on = allCb.checked;
      toggleablePlatforms.forEach((p) => {
        send({ type: 'setProviderEnabled', platform: p.platform, enabled: on });
      });
      stopIfBusy();
    });
    settingsContentEl.appendChild(allBar);

    // Enabled providers first, then configured (or keyless) ones, then alphabetical.
    const provs = state.platforms.slice().sort((a, b) =>
      (Number(disabledSet.has(a.platform)) - Number(disabledSet.has(b.platform))) ||
      (Number(!!b.configured) - Number(!!a.configured)) || a.name.localeCompare(b.name));

    provs.forEach((p) => {
      // Skip the old 'custom' platform card — we now have a dedicated custom endpoints section
      if (p.platform === 'custom') return;
      // Skip providers the shared TierMux catalog currently has no models for — showing a
      // toggle with nothing behind it just confuses ("why is this provider empty?").
      if (remoteDisabledSet.has(p.platform)) return;

      const card = document.createElement('div');
      card.className = 'provider-card';

      const dotClass = !p.configured ? 'missing'
        : p.status === 'invalid' ? 'invalid'
        : p.status === 'rate_limited' ? 'rate_limited' : 'healthy';
      const isOpen = expandedProviders.has(p.platform);
      const keyCount = p.keyCount || 0;
      // A `keyOptional` platform (OpenCode Zen) is keyless AND keyed: no key is required, but a
      // stored key is the supported path — so the key UI must stay reachable instead of being
      // replaced by the inert "Keyless" badge.
      const keylessOnly = !!p.keyless && !p.keyOptional;
      // A rotation-pool count reads as a real badge, not just plain text — a glance should
      // tell you "this provider has more than one key" without opening it.
      const keyStatusHtml = keylessOnly ? 'keyless'
        : keyCount > 1 ? `<span class="prov-badge" title="${keyCount} keys in the rotation pool">${keyCount}</span> keys`
        : keyCount === 1 ? 'key set'
        : p.keyOptional ? 'keyless · optional key'
        : 'no key';
      const keyBtnText = keylessOnly ? 'Keyless'
        : keyCount > 0 ? 'Add key'
        : 'Set key';
      const keyBtnTitle = keylessOnly ? 'Keyless provider'
        : p.keyOptional ? 'Optional: a key raises your limits (free tier works without one)'
        : keyCount > 0 ? 'Add another API key to the rotation pool'
        : 'Set API key';
      const provModels = modelsByPlatform[p.platform] || [];
      const isProviderDisabled = (state.disabledProviders || []).includes(p.platform);
      const head = document.createElement('div');
      head.className = 'provider-head';
      head.innerHTML = `
        <span class="status-dot status-${dotClass}"></span>
        <span class="provider-name">${escapeHtml(p.name)}</span>
        <span class="muted prov-status">${keyStatusHtml}</span>
        <button class="icon-btn prov-key-btn" data-platform="${p.platform}" title="${keyBtnTitle}">${keyBtnText}</button>
        <span class="chev">${isOpen ? '▾' : '▸'}</span>`;

      // Provider on/off toggle switch — inserted before the status dot.
      const sw = document.createElement('label');
      sw.className = 'prov-switch';
      sw.title = `Enable / disable all models for ${p.name}`;
      const swCb = document.createElement('input');
      swCb.type = 'checkbox';
      swCb.checked = !isProviderDisabled;
      const swTrack = document.createElement('span');
      swTrack.className = 'sw-track';
      const swThumb = document.createElement('span');
      swThumb.className = 'sw-thumb';
      swTrack.appendChild(swThumb);
      sw.appendChild(swCb);
      sw.appendChild(swTrack);
      head.insertBefore(sw, head.firstChild);
      sw.addEventListener('click', (ev) => ev.stopPropagation());
      swCb.addEventListener('change', () => {
        send({ type: 'setProviderEnabled', platform: p.platform, enabled: swCb.checked });
        stopIfBusy();
      });

      const body = document.createElement('div');
      body.className = 'provider-body' + (isOpen ? '' : ' hidden');
      head.addEventListener('click', () => {
        const closed = body.classList.toggle('hidden');
        head.querySelector('.chev').textContent = closed ? '▸' : '▾';
        if (closed) expandedProviders.delete(p.platform);
        else expandedProviders.add(p.platform);
      });

      // Provider-level key button in the header
      const provKeyBtn = head.querySelector('.prov-key-btn');
      if (provKeyBtn) {
        provKeyBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (keylessOnly) return;
          send(keyCount > 0 ? { type: 'addKey', platform: p.platform } : { type: 'setKey', platform: p.platform });
        });
      }

      // Base-URL override — shown only when one is stored (a built-in provider's URL comes
      // from the catalog; Cloudflare builds its own from the Account ID). A saved override
      // stays in force, so it must stay visible and clearable.
      if (p.endpoint) {
        const epLabel = el('div', 'muted');
        epLabel.textContent = 'Base URL override (custom — remote default is not in use)';
        epLabel.style.marginBottom = '4px';
        body.appendChild(epLabel);
        const epInput = document.createElement('input');
        epInput.type = 'text';
        epInput.className = 'endpoint';
        epInput.placeholder = p.defaultBaseUrl || '';
        epInput.value = p.endpoint;
        body.appendChild(epInput);
        const epRow = document.createElement('div');
        epRow.className = 'row-actions';
        epRow.style.marginTop = '4px';
        const saveEp = document.createElement('button');
        saveEp.className = 'secondary';
        saveEp.textContent = 'Save URL';
        saveEp.addEventListener('click', () => {
          const url = epInput.value.trim();
          if (url && !/^https?:\/\/.+/i.test(url)) { card.classList.add('invalid'); return; }
          card.classList.remove('invalid');
          send({ type: 'setEndpoint', platform: p.platform, url });
        });
        const resetEp = document.createElement('button');
        resetEp.className = 'icon-btn';
        resetEp.textContent = 'Use default';
        resetEp.title = 'Drop the override and go back to the remotely-resolved URL';
        resetEp.addEventListener('click', () => { epInput.value = ''; send({ type: 'resetEndpoint', platform: p.platform }); });
        epRow.appendChild(saveEp);
        epRow.appendChild(resetEp);
        body.appendChild(epRow);
      }

      // Cloudflare: Account ID (separate from API token)
      if (p.platform === 'cloudflare') {
        const cfSection = document.createElement('div');
        cfSection.className = 'key-chips';
        cfSection.style.marginTop = '8px';
        const cfLabel = document.createElement('span');
        cfLabel.className = 'muted';
        cfLabel.textContent = 'Account ID';
        cfLabel.style.paddingRight = '8px';
        cfSection.appendChild(cfLabel);

        const cfChip = document.createElement('div');
        cfChip.className = 'key-chip';
        const cfSpan = document.createElement('span');
        cfSpan.className = 'key-hint';
        if (p.cloudflareAccountId) {
          cfSpan.textContent = p.cloudflareAccountId;
        } else {
          cfSpan.textContent = 'Not set';
          cfSpan.style.opacity = '0.5';
        }
        cfChip.appendChild(cfSpan);

        if (p.cloudflareAccountId) {
          const cfClearBtn = document.createElement('button');
          cfClearBtn.className = 'key-del icon-btn';
          cfClearBtn.title = 'Clear Account ID';
          cfClearBtn.textContent = '✕';
          cfClearBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            send({ type: 'clearCloudflareAccountId' });
          });
          cfChip.appendChild(cfClearBtn);
        }
        cfSection.appendChild(cfChip);

        const cfSetBtn = document.createElement('button');
        cfSetBtn.className = 'secondary';
        cfSetBtn.textContent = p.cloudflareAccountId ? 'Change' : 'Set';
        cfSetBtn.style.marginLeft = '8px';
        cfSetBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const id = prompt('Cloudflare Account ID:', '');
          if (id !== null && id.trim()) {
            send({ type: 'setCloudflareAccountId', accountId: id.trim() });
          } else if (id !== null && id.trim() === '' && p.cloudflareAccountId) {
            send({ type: 'clearCloudflareAccountId' });
          }
        });
        cfSection.appendChild(cfSetBtn);
        body.appendChild(cfSection);
      }

      // Key pool management (only for keyed, non-custom providers — and for a keyOptional one
      // whose optional key is stored, so it can be rotated/removed like any other)
      if (!keylessOnly) {
        const keyHints = p.keyHints || [];
        if (keyHints.length > 0) {
          const keySecTitle = document.createElement('div');
          keySecTitle.className = 'muted prov-models-title';
          keySecTitle.textContent = keyHints.length > 1 ? `API Keys (${keyHints.length} · rotating on rate-limit)` : 'API Key';
          body.appendChild(keySecTitle);

          const chips = document.createElement('div');
          chips.className = 'key-chips';
          keyHints.forEach((hint, idx) => {
            const chip = document.createElement('div');
            chip.className = 'key-chip';
            const span = document.createElement('span');
            span.className = 'key-hint';
            span.textContent = hint;
            const del = document.createElement('button');
            del.className = 'key-del icon-btn';
            del.title = 'Remove this key';
            del.textContent = '✕';
            let confirming = false;
            let cancelBtn = null;
            del.addEventListener('click', (ev) => {
              ev.stopPropagation();
              if (!confirming) {
                confirming = true;
                chip.classList.add('confirming');
                span.textContent = 'Remove this key?';
                del.textContent = 'Yes';
                del.style.color = 'var(--vscode-errorForeground)';
                del.style.opacity = '1';
                cancelBtn = document.createElement('button');
                cancelBtn.className = 'icon-btn';
                cancelBtn.textContent = 'No';
                cancelBtn.style.opacity = '1';
                cancelBtn.addEventListener('click', (e) => {
                  e.stopPropagation();
                  confirming = false;
                  chip.classList.remove('confirming');
                  span.textContent = hint;
                  del.textContent = '✕';
                  del.style.color = '';
                  del.style.opacity = '';
                  cancelBtn.remove();
                  cancelBtn = null;
                });
                chip.appendChild(cancelBtn);
              } else {
                send({ type: 'removeKeyAt', platform: p.platform, index: idx });
              }
            });
            chip.appendChild(span);
            chip.appendChild(del);
            chips.appendChild(chip);
          });
          body.appendChild(chips);
        }
      }

      // Models for this provider (enable toggles)
      const models = modelsByPlatform[p.platform] || [];
      const modelCbs = []; // individual model checkboxes, for the bulk toggle to sync
      let allModelCb = null; // per-provider "all models" checkbox (created when there are models)
      if (models.length) {
        const mt = document.createElement('div');
        mt.className = 'prov-models-head';
        const mtLabel = document.createElement('span');
        mtLabel.className = 'muted prov-models-title';
        mtLabel.textContent = isProviderDisabled ? 'Models (provider off — not routing)' : 'Models';
        mt.appendChild(mtLabel);

        // Per-provider bulk toggle — check / uncheck every model for this provider.
        allModelCb = document.createElement('input');
        allModelCb.type = 'checkbox';
        allModelCb.className = 'prov-models-all';
        allModelCb.title = 'Toggle all models for this provider';
        allModelCb.checked = models.every((e) => e.enabled);
        allModelCb.indeterminate = !allModelCb.checked && models.some((e) => e.enabled);
        allModelCb.addEventListener('change', () => {
          const on = allModelCb.checked;
          models.forEach((e, i) => { e.enabled = on; if (modelCbs[i]) modelCbs[i].checked = on; });
          allModelCb.indeterminate = false;
          send({ type: 'setFallbackConfig', entries });
          stopIfBusy();
        });
        mt.appendChild(allModelCb);
        body.appendChild(mt);
      }
      models.forEach((e) => {
        const m = cat[e.platform + '::' + e.modelId] || {};
        const caps = [];
        if (m.supportsTools) caps.push('T');
        if (m.supportsVision) caps.push('V');
        if (m.supportsReasoning) caps.push('R');
        // Row is a <label> so clicking the model name / meta toggles the checkbox,
        // not just the small box itself. Mutate the entry by reference (not by
        // findIndex, which can resolve to the wrong entry when a model has a
        // duplicate fallback row — that made the second row's checkbox a no-op).
        const row = document.createElement('label');
        row.className = 'pm-row';
        if (isProviderDisabled) row.style.opacity = '.4';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!e.enabled;
        cb.addEventListener('change', () => {
          e.enabled = cb.checked;
          send({ type: 'setFallbackConfig', entries });
          // Keep the bulk toggle in sync with the individual rows.
          if (allModelCb) {
            allModelCb.checked = models.every((x) => x.enabled);
            allModelCb.indeterminate = !allModelCb.checked && models.some((x) => x.enabled);
          }
          stopIfBusy();
        });
        modelCbs.push(cb);
        const info = document.createElement('div');
        info.className = 'pm-info';
        info.innerHTML = `<div class="pm-name">${escapeHtml(m.displayName || e.modelId)}</div>
          <div class="meta">ctx ${m.contextWindow ? fmtTokens(m.contextWindow) : '?'} · ${escapeHtml(m.sizeLabel || '')} · ${escapeHtml(m.monthlyTokenBudget || '')}</div>`;
        const capsEl = document.createElement('div');
        capsEl.className = 'caps';
        capsEl.innerHTML = caps.map((c) => `<span class="cap" title="${c === 'T' ? 'tools' : c === 'V' ? 'vision' : 'reasoning'}">${c}</span>`).join('');
        row.appendChild(cb);
        row.appendChild(info);
        row.appendChild(capsEl);
        body.appendChild(row);
      });

      card.appendChild(head);
      card.appendChild(body);
      settingsContentEl.appendChild(card);
    });

    // ============ CUSTOM ENDPOINTS SECTION ============
    const customEndpoints = (state.customEndpoints || []);
    if (customEndpoints.length > 0 || true) { // Always show the section
      const headRow = el('div', 'cf-head-row');
      headRow.style.marginTop = '24px';
      const sectionTitle = document.createElement('div');
      sectionTitle.className = 'section-title';
      sectionTitle.style.margin = '0';
      sectionTitle.textContent = 'Custom Endpoints';
      headRow.appendChild(sectionTitle);
      if (cfForm) {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'cf-cancel';
        cancel.innerHTML = '✕ Cancel';
        cancel.addEventListener('click', () => { cfForm = null; renderSettings(); });
        headRow.appendChild(cancel);
      }
      settingsContentEl.appendChild(headRow);

      if (!cfForm) {
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'custom-add-row';
        addBtn.style.marginTop = '8px';
        addBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add custom endpoint';
        addBtn.addEventListener('click', () => {
          cfForm = { name: '', url: '', type: 'openai-chat', key: '', phase: 'form', error: '', endpointId: null, models: [] };
          renderSettings();
        });
        settingsContentEl.appendChild(addBtn);
      } else {
        settingsContentEl.appendChild(buildCustomEndpointForm());
      }

      customEndpoints.forEach((ep) => {
        const card = document.createElement('div');
        card.className = 'provider-card custom-endpoint-card';

        const isOpen = expandedProviders.has('custom_' + ep.id);
        const keyStatusText = ep.configured ? 'key set' : 'no key';
        const protocolLabel = ep.type === 'anthropic-messages' ? 'Anthropic Messages' : ep.type === 'openai-responses' ? 'OpenAI Responses' : 'OpenAI Chat';
        const head = document.createElement('div');
        head.className = 'provider-head';
        head.innerHTML = `
          <span class="status-dot status-${ep.configured ? 'healthy' : 'missing'}"></span>
          <span class="provider-name">${escapeHtml(ep.name)}</span>
          <span class="ep-protocol-tag">${protocolLabel}</span>
          <span class="muted prov-models-title">${ep.modelCount} model${ep.modelCount === 1 ? '' : 's'}</span>
          <span class="chev">${isOpen ? '▾' : '▸'}</span>
        `;

        const body = document.createElement('div');
        body.className = 'provider-body' + (isOpen ? '' : ' hidden');
        head.addEventListener('click', () => {
          const closed = body.classList.toggle('hidden');
          head.querySelector('.chev').textContent = closed ? '▸' : '▾';
          if (closed) expandedProviders.delete('custom_' + ep.id);
          else expandedProviders.add('custom_' + ep.id);
        });

        // Name display + edit button
        const nameRow = document.createElement('div');
        nameRow.style.marginBottom = '8px';
        nameRow.innerHTML = `<span class="muted">Name: </span><strong>${escapeHtml(ep.name)}</strong>`;
        const editNameBtn = document.createElement('button');
        editNameBtn.className = 'icon-btn';
        editNameBtn.textContent = 'Rename';
        editNameBtn.style.marginLeft = '8px';
        editNameBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const res = await inlineDialog({
            title: 'Rename endpoint',
            fields: [{ label: 'Name', value: ep.name }],
            okLabel: 'Rename',
          });
          const newName = res ? (res[0] || '').trim() : '';
          if (newName && newName !== ep.name) {
            send({ type: 'updateCustomEndpoint', id: ep.id, name: newName });
          }
        });
        nameRow.appendChild(editNameBtn);
        body.appendChild(nameRow);

        // Base URL input + Save button
        const epInput = document.createElement('input');
        epInput.type = 'text';
        epInput.className = 'endpoint';
        epInput.placeholder = 'https://...';
        epInput.value = ep.baseUrl;
        body.appendChild(epInput);
        const epRow = document.createElement('div');
        epRow.className = 'row-actions';
        epRow.style.marginTop = '4px';
        const saveEp = document.createElement('button');
        saveEp.className = 'secondary';
        saveEp.textContent = 'Save URL';
        saveEp.addEventListener('click', () => {
          const url = epInput.value.trim();
          if (!/^https?:\/\/.+/i.test(url)) {
            void inlineDialog({ title: 'Invalid base URL', message: 'Base URL must start with http:// or https://', okLabel: 'OK' });
            return;
          }
          send({ type: 'updateCustomEndpoint', id: ep.id, baseUrl: url });
        });
        const resetEp = document.createElement('button');
        resetEp.className = 'icon-btn';
        resetEp.textContent = 'Reset';
        resetEp.addEventListener('click', () => { epInput.value = ep.baseUrl; });
        epRow.appendChild(saveEp);
        epRow.appendChild(resetEp);
        body.appendChild(epRow);

        // Protocol select + Save — most endpoints are Chat Completions and never touch this,
        // but a wire-protocol mismatch here is a silent-failure trap (every request 404s or
        // 401s in a way that reads exactly like a bad key), so it stays editable after creation
        // rather than locked in at add-time.
        const protoRow = document.createElement('div');
        protoRow.className = 'row-actions';
        protoRow.style.marginTop = '8px';
        protoRow.style.alignItems = 'center';
        const protoLabel = document.createElement('span');
        protoLabel.className = 'muted';
        protoLabel.textContent = 'Protocol: ';
        const protoSelect = document.createElement('select');
        [
          { value: 'openai-chat', label: 'OpenAI — Chat Completions' },
          { value: 'openai-responses', label: 'OpenAI — Responses API' },
          { value: 'anthropic-messages', label: 'Anthropic — Messages API' },
        ].forEach((o) => {
          const opt = document.createElement('option');
          opt.value = o.value; opt.textContent = o.label;
          if ((ep.type || 'openai-chat') === o.value) opt.selected = true;
          protoSelect.appendChild(opt);
        });
        const saveProto = document.createElement('button');
        saveProto.className = 'secondary';
        saveProto.textContent = 'Save';
        saveProto.addEventListener('click', () => {
          send({ type: 'updateCustomEndpoint', id: ep.id, endpointType: protoSelect.value });
        });
        protoRow.appendChild(protoLabel);
        protoRow.appendChild(protoSelect);
        protoRow.appendChild(saveProto);
        body.appendChild(protoRow);

        // Key status + Set/Update/Clear button
        const keyRow = document.createElement('div');
        keyRow.style.marginTop = '8px';
        keyRow.innerHTML = `<span class="muted">Key: </span><span>${ep.configured ? '•••• Set' : 'Not set'}</span>`;
        const keyBtn = document.createElement('button');
        keyBtn.className = 'secondary';
        keyBtn.textContent = ep.configured ? 'Update key' : 'Set key';
        keyBtn.style.marginLeft = '8px';
        keyBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const action = ep.configured ? 'Update' : 'Set';
          const res = await inlineDialog({
            title: `${action} API key — ${ep.name}`,
            fields: [{ label: 'API key (leave empty to clear)', secret: true }],
            okLabel: action,
          });
          if (res !== null) {
            send({ type: 'setCustomEndpointKey', id: ep.id, key: (res[0] || '').trim() });
          }
        });
        keyRow.appendChild(keyBtn);
        if (ep.configured) {
          const clearKeyBtn = document.createElement('button');
          clearKeyBtn.className = 'icon-btn';
          clearKeyBtn.textContent = 'Clear';
          clearKeyBtn.style.marginLeft = '4px';
          clearKeyBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            send({ type: 'setCustomEndpointKey', id: ep.id, key: null });
          });
          keyRow.appendChild(clearKeyBtn);
        }
        body.appendChild(keyRow);

        // Models section
        const mt = document.createElement('div');
        mt.className = 'muted prov-models-title';
        mt.style.marginTop = '12px';
        mt.textContent = 'Models';
        body.appendChild(mt);

        // Get models for this endpoint from fallback chain
        const epModels = state.fallback.filter((e) => e.platform === 'custom' && e.modelId.startsWith(ep.id + '::'));
        if (epModels.length === 0) {
          const emptyHint = document.createElement('div');
          emptyHint.className = 'muted';
          emptyHint.style.marginBottom = '8px';
          emptyHint.textContent = 'No models yet. Add a model ID to get started.';
          body.appendChild(emptyHint);
        }

        epModels.forEach((e) => {
          const idx = entries.findIndex((x) => x.platform === e.platform && x.modelId === e.modelId);
          const upstreamId = e.modelId.split('::').slice(1).join('::');
          const modelMeta = (ep.models || []).find((cm) => cm.modelId === upstreamId) || {};
          const row = document.createElement('div');
          row.className = 'pm-row';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = !!e.enabled;
          cb.addEventListener('change', () => { entries[idx].enabled = cb.checked; send({ type: 'setFallbackConfig', entries }); });
          const info = document.createElement('div');
          info.className = 'pm-info';
          info.innerHTML = `<div class="pm-name">${escapeHtml(upstreamId)}</div>`;

          // Capability ticks — a custom endpoint has no catalog entry to learn Tools/Vision/
          // Reasoning support from (see Router.customModelCaps), so the router trusts exactly
          // what's ticked here. Tools defaults ON (most OpenAI/Anthropic-compatible endpoints
          // support tool calling); Vision/Reasoning default OFF until the user confirms them.
          const caps = document.createElement('div');
          caps.className = 'custom-model-caps';
          [
            { key: 'supportsTools', label: 'T', title: 'Tools', on: modelMeta.supportsTools !== false },
            { key: 'supportsVision', label: 'V', title: 'Vision', on: !!modelMeta.supportsVision },
            { key: 'supportsReasoning', label: 'R', title: 'Reasoning', on: !!modelMeta.supportsReasoning },
          ].forEach((def) => {
            const tick = document.createElement('button');
            tick.type = 'button';
            tick.className = 'cap-tick' + (def.on ? ' on' : '');
            tick.textContent = def.label;
            tick.title = `${def.title} — ${def.on ? 'supported' : 'not supported'} (click to toggle)`;
            tick.addEventListener('click', (ev) => {
              ev.stopPropagation();
              const next = !tick.classList.contains('on');
              tick.classList.toggle('on', next);
              tick.title = `${def.title} — ${next ? 'supported' : 'not supported'} (click to toggle)`;
              send({ type: 'setCustomModelCaps', endpointId: ep.id, modelId: upstreamId, [def.key]: next });
            });
            caps.appendChild(tick);
          });

          const delBtn = document.createElement('button');
          delBtn.className = 'icon-btn';
          delBtn.textContent = '✕';
          delBtn.title = 'Remove model';
          delBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            if (await inlineDialog({ title: 'Remove model?', message: `Remove "${upstreamId}" from this endpoint?`, okLabel: 'Remove', danger: true })) {
              send({ type: 'removeCustomModel', endpointId: ep.id, modelId: upstreamId });
            }
          });
          row.appendChild(cb);
          row.appendChild(info);
          row.appendChild(caps);
          row.appendChild(delBtn);
          body.appendChild(row);
        });

        // Add model button
        const addModelRow = document.createElement('div');
        addModelRow.style.marginTop = '8px';
        const addModelBtn = document.createElement('button');
        addModelBtn.className = 'secondary';
        addModelBtn.textContent = '+ Add model';
        addModelBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const res = await inlineDialog({
            title: 'Add model',
            fields: [{ label: 'Model ID', placeholder: 'e.g., llama-3.1-8b-instruct' }],
            okLabel: 'Add',
          });
          const modelId = res ? (res[0] || '').trim() : '';
          if (!modelId) return;
          send({ type: 'addCustomModel', endpointId: ep.id, modelId });
        });
        addModelRow.appendChild(addModelBtn);

        // Fetch-models button — discover the endpoint's catalog from <baseUrl>/models and
        // render a clickable list (Kilo/Cline-style), instead of typing every ID by hand.
        const discovery = fetchedEndpointModels.get(ep.id);
        const fetchBtn = document.createElement('button');
        fetchBtn.className = 'secondary';
        fetchBtn.style.marginLeft = '8px';
        fetchBtn.textContent = discovery && discovery.loading ? 'Fetching…' : '⟳ Fetch models from API';
        fetchBtn.disabled = !!(discovery && discovery.loading);
        fetchBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          fetchedEndpointModels.set(ep.id, { loading: true });
          send({ type: 'fetchCustomEndpointModels', id: ep.id });
          renderSettings();
        });
        addModelRow.appendChild(fetchBtn);
        body.appendChild(addModelRow);

        // Discovered-models list (clickable chips). Only the IDs not already added are shown.
        if (discovery && !discovery.loading) {
          const wrap = document.createElement('div');
          wrap.style.marginTop = '8px';
          if (discovery.error) {
            wrap.className = 'muted';
            wrap.style.color = 'var(--vscode-errorForeground)';
            wrap.textContent = 'Could not fetch models: ' + discovery.error;
          } else {
            const added = new Set(epModels.map((e) => e.modelId.split('::').slice(1).join('::')));
            const fresh = (discovery.models || []).filter((id) => !added.has(id));
            if (!discovery.models || discovery.models.length === 0) {
              wrap.className = 'muted';
              wrap.textContent = 'The endpoint returned no models.';
            } else if (fresh.length === 0) {
              wrap.className = 'muted';
              wrap.textContent = 'All ' + discovery.models.length + ' models from this endpoint are already added.';
            } else {
              const label = document.createElement('div');
              label.className = 'muted';
              label.style.marginBottom = '6px';
              label.textContent = 'Click to add (' + fresh.length + ' available):';
              wrap.appendChild(label);
              const chips = document.createElement('div');
              chips.className = 'model-chip-row';
              chips.style.display = 'flex';
              chips.style.flexWrap = 'wrap';
              chips.style.gap = '6px';
              fresh.forEach((id) => {
                const chip = document.createElement('button');
                chip.className = 'secondary model-chip';
                chip.textContent = '+ ' + id;
                chip.title = 'Add ' + id;
                chip.addEventListener('click', (ev) => {
                  ev.stopPropagation();
                  send({ type: 'addCustomModel', endpointId: ep.id, modelId: id });
                  chip.disabled = true;
                  chip.textContent = '✓ ' + id;
                });
                chips.appendChild(chip);
              });
              wrap.appendChild(chips);
              if (fresh.length > 1) {
                const addAll = document.createElement('button');
                addAll.className = 'secondary';
                addAll.style.marginTop = '8px';
                addAll.textContent = 'Add all ' + fresh.length;
                addAll.addEventListener('click', (ev) => {
                  ev.stopPropagation();
                  fresh.forEach((id) => send({ type: 'addCustomModel', endpointId: ep.id, modelId: id }));
                  addAll.disabled = true;
                  addAll.textContent = '✓ Added';
                });
                wrap.appendChild(addAll);
              }
            }
          }
          body.appendChild(wrap);
        }

        // Remove endpoint button
        const removeRow = document.createElement('div');
        removeRow.style.marginTop = '16px';
        const removeBtn = document.createElement('button');
        removeBtn.className = 'icon-btn';
        removeBtn.style.color = 'var(--vscode-errorForeground)';
        removeBtn.textContent = 'Remove endpoint';
        removeBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          if (await inlineDialog({ title: 'Remove endpoint?', message: `Remove "${ep.name}"? This removes all its models and keys.`, okLabel: 'Remove', danger: true })) {
            send({ type: 'removeCustomEndpoint', id: ep.id });
          }
        });
        removeRow.appendChild(removeBtn);
        body.appendChild(removeRow);

        card.appendChild(head);
        card.appendChild(body);
        settingsContentEl.appendChild(card);
      });
    }
  }

  /** Installed skills first (what `/name` can run today), then the browsable catalog. Skills
   *  have no official registry, so the catalog is whatever `tiermux.skillRegistryUrl` serves. */
  function renderSkillsSection() {
    const installed = state.skills || [];
    const installedNames = new Set(installed.map((s) => s.name));

    const title = el('div', 'section-title');
    title.textContent = 'Skills';
    settingsContentEl.appendChild(title);
    const hint = el('div', 'muted');
    hint.textContent = 'A skill is a saved prompt you run as /name. Installed ones go to .agents/skills/, shared with other agent tools.';
    settingsContentEl.appendChild(hint);

    const actions = el('div', 'row-actions');
    actions.style.margin = '6px 0';
    const reBtn = document.createElement('button');
    reBtn.className = 'secondary';
    reBtn.textContent = '⟳ Refresh catalog';
    reBtn.addEventListener('click', () => { skillCatalog = null; renderSettings(); send({ type: 'loadSkillCatalog' }); });
    actions.appendChild(reBtn);
    settingsContentEl.appendChild(actions);

    const instTitle = el('div', 'section-title');
    instTitle.textContent = `Installed (${installed.length}) — run with /name`;
    settingsContentEl.appendChild(instTitle);
    installed.forEach((sk) => {
      const card = el('div', 'skill-card');
      const head = el('div', 'skill-card-head');
      head.innerHTML = `<span class="skill-name">/${escapeHtml(sk.name)}</span>`
        + `<span class="skill-badge">${sk.removable ? 'installed' : 'bundled'}</span>`;
      if (sk.removable) {
        const rm = document.createElement('button');
        rm.className = 'icon-btn';
        rm.textContent = '✕';
        rm.title = 'Remove skill';
        rm.style.marginLeft = 'auto';
        rm.addEventListener('click', () => send({ type: 'uninstallSkill', name: sk.name }));
        head.appendChild(rm);
      }
      const desc = el('div', 'skill-desc');
      desc.textContent = sk.detail || '';
      card.append(head, desc);
      settingsContentEl.appendChild(card);
    });

    const catTitle = el('div', 'section-title');
    catTitle.textContent = 'Browse';
    settingsContentEl.appendChild(catTitle);
    const warn = el('div', 'muted');
    warn.textContent = 'A skill is a prompt that steers the agent, so it runs with the agent\'s permissions — open the source and read it before installing. "vendor repo" means only that it installs from the vendor\'s own repository, not that anyone reviewed it. Set tiermux.skillRegistryUrl to browse another catalog.';
    settingsContentEl.appendChild(warn);

    const rsearch = document.createElement('input');
    rsearch.type = 'text';
    rsearch.className = 'settings-search';
    rsearch.placeholder = 'Search every published skill… — empty shows the curated list';
    settingsContentEl.appendChild(rsearch);

    skillResultsEl = document.createElement('div');
    settingsContentEl.appendChild(skillResultsEl);
    rsearch.addEventListener('input', () => {
      const q = rsearch.value.trim();
      if (q.length < 2) { renderSkillItems(skillCatalog || []); return; }
      const id = ++skillSearchId;
      skillResultsEl.innerHTML = '<div class="muted">Searching the directory…</div>';
      clearTimeout(skillSearchTimer);
      skillSearchTimer = setTimeout(() => send({ type: 'searchSkillRegistry', queryId: id, query: q }), 350);
    });

    if (skillCatalog === null) {
      skillResultsEl.innerHTML = '<div class="muted">Loading catalog…</div>';
      send({ type: 'loadSkillCatalog' });
      return;
    }
    renderSkillItems(skillCatalog);
  }

  /** Catalog entries or directory results — same card either way; only the trust badge differs. */
  function renderSkillItems(items) {
    if (!skillResultsEl) return;
    skillResultsEl.innerHTML = '';
    const installedNames = new Set((state.skills || []).map((s) => s.name));
    if (!items.length) {
      const none = el('div', 'muted');
      none.textContent = 'Nothing to show — try the search box, or add a skill from GitHub.';
      skillResultsEl.appendChild(none);
      return;
    }
    items.forEach((it) => {
      const already = installedNames.has(it.skill || it.id);
      const card = el('div', 'skill-card');
      const tags = (it.tags || []).map((t) => `<span class="skill-tag">${escapeHtml(t)}</span>`).join('');
      const link = it.homepage || `https://github.com/${it.source}`;
      card.innerHTML = `<div class="skill-card-head"><span class="skill-name">${escapeHtml(it.name)}</span>`
        + (it.verified ? '<span class="skill-badge verified" title="Installs from the vendor\'s own repository. Not a review of the content.">vendor repo</span>' : '')
        + `</div><div class="skill-desc">${escapeHtml(it.description || '')}</div>`
        + `<div class="skill-meta"><a href="${escapeHtml(link)}" title="Read the source before installing">${escapeHtml(it.source)}${it.skill ? ' / ' + escapeHtml(it.skill) : ''}</a>${tags}</div>`;
      const btn = document.createElement('button');
      btn.className = already ? 'secondary' : 'primary';
      btn.textContent = already ? 'Installed' : 'Install';
      btn.disabled = already;
      btn.addEventListener('click', () => {
        btn.disabled = true;
        btn.textContent = 'Installing…';
        send({ type: 'installSkill', item: it });
      });
      card.appendChild(btn);
      skillResultsEl.appendChild(card);
    });
  }

  function renderMcpSection() {
    const title = document.createElement('div');
    title.className = 'section-title';
    title.textContent = 'MCP Servers';
    settingsContentEl.appendChild(title);
    const hint = document.createElement('div');
    hint.className = 'muted';
    hint.textContent = 'Tools from configured MCP servers are available to the agent.';
    settingsContentEl.appendChild(hint);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    actions.style.margin = '6px 0';
    const addBtn = document.createElement('button');
    addBtn.className = 'secondary';
    addBtn.textContent = '+ Add server';
    addBtn.addEventListener('click', () => { mcpFormOpenFor = ''; renderSettings(); });
    const editBtn = document.createElement('button');
    editBtn.className = 'icon-btn';
    editBtn.textContent = 'Edit in settings.json';
    editBtn.addEventListener('click', () => send({ type: 'editMcp' }));
    const reBtn = document.createElement('button');
    reBtn.className = 'icon-btn';
    reBtn.textContent = '⟳ Reconnect';
    reBtn.addEventListener('click', () => send({ type: 'reconnectMcp' }));
    actions.appendChild(addBtn);
    actions.appendChild(editBtn);
    actions.appendChild(reBtn);
    settingsContentEl.appendChild(actions);

    if (mcpFormOpenFor === '') renderMcpForm(null);

    const servers = state.mcp || [];
    if (!servers.length && mcpFormOpenFor === null) {
      const none = document.createElement('div');
      none.className = 'muted';
      none.textContent = 'No MCP servers configured yet — add one below.';
      settingsContentEl.appendChild(none);
    }
    servers.forEach((s) => {
      const raw = (state.mcpServers || {})[s.name];
      if (mcpFormOpenFor === s.name) { renderMcpForm(s.name); return; }
      // Avatar tile + corner badge: shape says local vs remote, badge colour says
      // healthy/error — two facts that used to share one dot doing double duty.
      const enabled = !raw || raw.enabled !== false;
      const isRemote = !!raw && raw.type === 'remote';
      const badgeCls = !enabled ? '' : s.status === 'connected' ? 'healthy' : s.status === 'error' ? 'invalid' : '';

      const card = document.createElement('div');
      card.className = 'mcp-server';

      const head = document.createElement('div');
      head.className = 'mcp-server-head';
      const tile = el('span', 'mcp-tile');
      tile.innerHTML = (isRemote ? ICON.cloud : ICON.server) + `<i class="mcp-tile-badge ${badgeCls}"></i>`;
      const info = el('div', 'mcp-server-info');
      info.innerHTML = `<div class="mcp-server-name">${escapeHtml(s.name)}</div><div class="mcp-server-meta">${isRemote ? 'Remote' : 'Local'} · ${!enabled ? 'disabled' : s.status === 'connected' ? s.toolCount + ' tools' : escapeHtml(s.status)}</div>`;
      const actions = el('div', 'mcp-server-actions');
      const enableSw = renderToggle(enabled, (checked) => {
        send({ type: 'setMcpServerEnabled', name: s.name, enabled: checked });
      });
      enableSw.style.marginLeft = '0';
      enableSw.addEventListener('click', (ev) => ev.stopPropagation());
      const editSrvBtn = document.createElement('button');
      editSrvBtn.className = 'icon-btn';
      editSrvBtn.textContent = '✎';
      editSrvBtn.title = 'Edit server';
      editSrvBtn.addEventListener('click', (ev) => { ev.stopPropagation(); mcpFormOpenFor = s.name; renderSettings(); });
      const rm = document.createElement('button');
      rm.className = 'icon-btn';
      rm.textContent = '✕';
      rm.title = 'Remove server';
      rm.addEventListener('click', (ev) => { ev.stopPropagation(); send({ type: 'removeMcpServer', name: s.name }); });
      const chev = el('span', 'chev');
      chev.textContent = '▸';
      actions.append(enableSw, editSrvBtn, rm, chev);
      head.append(tile, info, actions);
      head.addEventListener('click', () => {
        const open = card.classList.toggle('open');
        chev.textContent = open ? '▾' : '▸';
      });
      card.appendChild(head);

      if (s.error) { const er = el('div', 'mcp-error'); er.textContent = s.error; card.appendChild(er); }
      if ((s.tools || []).length) {
        const tools = el('div', 'mcp-tools');
        (s.tools || []).forEach((t) => {
          const chip = el('span', 'mcp-tool-chip');
          chip.textContent = t;
          tools.appendChild(chip);
        });
        card.appendChild(tools);
      }
      settingsContentEl.appendChild(card);
    });

    // Marketplace: browse curated + search the remote registry.
    const mt = document.createElement('div');
    mt.className = 'section-title';
    mt.textContent = 'Add from registry';
    settingsContentEl.appendChild(mt);

    const rsearch = document.createElement('input');
    rsearch.type = 'text';
    rsearch.className = 'settings-search';
    rsearch.placeholder = 'Search the MCP registry (remote)… — empty shows curated';
    settingsContentEl.appendChild(rsearch);

    mcpResultsEl = document.createElement('div');
    settingsContentEl.appendChild(mcpResultsEl);
    renderMcpItems(state.mcpRegistry || []);

    rsearch.addEventListener('input', () => {
      const q = rsearch.value.trim();
      if (!q) { renderMcpItems(state.mcpRegistry || []); return; }
      const id = ++mcpSearchId;
      mcpResultsEl.innerHTML = '<div class="muted">Searching the registry…</div>';
      clearTimeout(mcpSearchTimer);
      mcpSearchTimer = setTimeout(() => send({ type: 'searchMcpRegistry', queryId: id, query: q }), 350);
    });
  }

  // Parses one KEY=VALUE (env) or Key: Value (headers) pair per non-empty line.
  function parsePairLines(text, sep) {
    const out = {};
    (text || '').split('\n').forEach((line) => {
      const t = line.trim();
      if (!t) return;
      const i = t.indexOf(sep);
      if (i <= 0) return;
      const k = t.slice(0, i).trim();
      const v = t.slice(i + sep.length).trim();
      if (k) out[k] = v;
    });
    return out;
  }
  function pairsToLines(obj, sep) {
    return Object.entries(obj || {}).map(([k, v]) => `${k}${sep}${v}`).join('\n');
  }

  /** Add/Edit form for a native-schema MCP server. `existingName` is null for a new
   *  server, or the name of the server being edited (config pre-filled from
   *  `state.mcpServers[existingName]`). Local vs Remote maps 1:1 to the underlying
   *  McpLocalConfig / McpRemoteConfig — no TierMux-specific fields are added. */
  function renderMcpForm(existingName) {
    const raw = existingName ? (state.mcpServers || {})[existingName] : null;
    const isRemote = raw ? raw.type === 'remote' : false;

    const card = document.createElement('div');
    card.className = 'provider-card mcp-form';
    const title = document.createElement('div');
    title.className = 'others-title';
    title.textContent = existingName ? `Edit "${existingName}"` : 'New MCP server';
    card.appendChild(title);

    const err = document.createElement('div');
    err.className = 'error hidden';
    card.appendChild(err);

    const field = (labelText, input) => {
      const row = document.createElement('div');
      row.className = 'pm-row';
      row.style.flexDirection = 'column';
      row.style.alignItems = 'stretch';
      const lbl = document.createElement('label');
      lbl.className = 'muted';
      lbl.textContent = labelText;
      row.appendChild(lbl);
      row.appendChild(input);
      card.appendChild(row);
      return input;
    };

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = existingName || '';
    nameInput.placeholder = 'e.g. filesystem';
    field('Name', nameInput);

    // Type selector
    const typeRow = document.createElement('div');
    typeRow.className = 'pm-row';
    const localLabel = document.createElement('label');
    const localRadio = document.createElement('input');
    localRadio.type = 'radio'; localRadio.name = 'mcp-type'; localRadio.checked = !isRemote;
    localLabel.appendChild(localRadio); localLabel.append(' Local (stdio)');
    const remoteLabel = document.createElement('label');
    const remoteRadio = document.createElement('input');
    remoteRadio.type = 'radio'; remoteRadio.name = 'mcp-type'; remoteRadio.checked = isRemote;
    remoteLabel.appendChild(remoteRadio); remoteLabel.append(' Remote');
    remoteLabel.style.marginLeft = '16px';
    typeRow.appendChild(localLabel);
    typeRow.appendChild(remoteLabel);
    card.appendChild(typeRow);

    // ---- Local fields ----
    const localBox = document.createElement('div');
    const commandInput = document.createElement('input');
    commandInput.type = 'text';
    commandInput.placeholder = 'npx';
    commandInput.value = !isRemote && raw && raw.command ? raw.command[0] || '' : '';
    const mkField = (parent, labelText, input) => {
      const row = document.createElement('div');
      row.className = 'pm-row';
      row.style.flexDirection = 'column';
      row.style.alignItems = 'stretch';
      const lbl = document.createElement('label');
      lbl.className = 'muted';
      lbl.textContent = labelText;
      row.appendChild(lbl);
      row.appendChild(input);
      parent.appendChild(row);
      return input;
    };
    mkField(localBox, 'Command (executable)', commandInput);
    const argsInput = document.createElement('textarea');
    argsInput.rows = 3;
    argsInput.placeholder = 'one argument per line';
    argsInput.value = !isRemote && raw && raw.command ? raw.command.slice(1).join('\n') : '';
    mkField(localBox, 'Arguments', argsInput);
    const envInput = document.createElement('textarea');
    envInput.rows = 3;
    envInput.placeholder = 'KEY=value (one per line)';
    envInput.value = !isRemote && raw ? pairsToLines(raw.environment, '=') : '';
    mkField(localBox, 'Environment variables', envInput);
    const cwdInput = document.createElement('input');
    cwdInput.type = 'text';
    cwdInput.placeholder = 'defaults to the workspace root';
    cwdInput.value = (!isRemote && raw && raw.cwd) || '';
    mkField(localBox, 'Working directory (optional)', cwdInput);
    card.appendChild(localBox);

    // ---- Remote fields ----
    const remoteBox = document.createElement('div');
    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.placeholder = 'https://example.com/mcp';
    urlInput.value = (isRemote && raw && raw.url) || '';
    mkField(remoteBox, 'URL', urlInput);
    const headersInput = document.createElement('textarea');
    headersInput.rows = 3;
    headersInput.placeholder = 'Header-Name: value (one per line)';
    headersInput.value = isRemote && raw ? pairsToLines(raw.headers, ': ') : '';
    mkField(remoteBox, 'Headers', headersInput);

    const oauthSel = document.createElement('select');
    [['auto', 'Auto-detect (default)'], ['disabled', 'Disabled'], ['custom', 'Custom…']].forEach(([v, lbl]) => {
      const o = document.createElement('option'); o.value = v; o.textContent = lbl; oauthSel.appendChild(o);
    });
    const existingOauth = isRemote && raw ? raw.oauth : undefined;
    oauthSel.value = existingOauth === false ? 'disabled' : existingOauth && typeof existingOauth === 'object' ? 'custom' : 'auto';
    mkField(remoteBox, 'OAuth configuration', oauthSel);
    const oauthBox = document.createElement('div');
    const oc = existingOauth && typeof existingOauth === 'object' ? existingOauth : {};
    const oClientId = document.createElement('input'); oClientId.type = 'text'; oClientId.value = oc.clientId || '';
    const oClientSecret = document.createElement('input'); oClientSecret.type = 'password'; oClientSecret.value = oc.clientSecret || '';
    const oRedirect = document.createElement('input'); oRedirect.type = 'text'; oRedirect.value = oc.redirectUri || '';
    const oScope = document.createElement('input'); oScope.type = 'text'; oScope.value = oc.scope || '';
    const oPort = document.createElement('input'); oPort.type = 'number'; oPort.value = oc.callbackPort || '';
    mkField(oauthBox, 'Client ID', oClientId);
    mkField(oauthBox, 'Client secret', oClientSecret);
    mkField(oauthBox, 'Redirect URI', oRedirect);
    mkField(oauthBox, 'Scope', oScope);
    mkField(oauthBox, 'Callback port', oPort);
    remoteBox.appendChild(oauthBox);
    card.appendChild(remoteBox);

    const syncType = () => {
      localBox.classList.toggle('hidden', remoteRadio.checked);
      remoteBox.classList.toggle('hidden', !remoteRadio.checked);
      oauthBox.classList.toggle('hidden', oauthSel.value !== 'custom');
    };
    localRadio.addEventListener('change', syncType);
    remoteRadio.addEventListener('change', syncType);
    oauthSel.addEventListener('change', syncType);
    syncType();

    // ---- Common fields ----
    const timeoutInput = document.createElement('input');
    timeoutInput.type = 'number';
    timeoutInput.placeholder = 'ms — blank uses the default';
    timeoutInput.value = (raw && raw.timeout) || '';
    field('Timeout (ms, optional)', timeoutInput);

    const enabledRow = document.createElement('label');
    enabledRow.className = 'pm-row';
    const enabledCb = document.createElement('input');
    enabledCb.type = 'checkbox';
    enabledCb.checked = !raw || raw.enabled !== false;
    enabledRow.appendChild(enabledCb);
    enabledRow.append(' Enabled');
    card.appendChild(enabledRow);

    // ---- Save / Cancel ----
    const btnRow = document.createElement('div');
    btnRow.className = 'row-actions';
    btnRow.style.marginTop = '8px';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'secondary';
    saveBtn.textContent = 'Save';
    saveBtn.addEventListener('click', () => {
      const name = nameInput.value.trim();
      err.classList.add('hidden');
      const fail = (msg) => { err.textContent = msg; err.classList.remove('hidden'); };
      if (!name) return fail('Name is required.');
      let config;
      if (remoteRadio.checked) {
        const url = urlInput.value.trim();
        if (!url) return fail('URL is required for a remote server.');
        config = {
          type: 'remote',
          url,
          enabled: enabledCb.checked,
        };
        const headers = parsePairLines(headersInput.value, ':');
        if (Object.keys(headers).length) config.headers = headers;
        if (oauthSel.value === 'disabled') config.oauth = false;
        else if (oauthSel.value === 'custom') {
          const oauth = {};
          if (oClientId.value.trim()) oauth.clientId = oClientId.value.trim();
          if (oClientSecret.value.trim()) oauth.clientSecret = oClientSecret.value.trim();
          if (oRedirect.value.trim()) oauth.redirectUri = oRedirect.value.trim();
          if (oScope.value.trim()) oauth.scope = oScope.value.trim();
          if (oPort.value.trim()) oauth.callbackPort = Number(oPort.value.trim());
          config.oauth = oauth;
        }
      } else {
        const command = commandInput.value.trim();
        if (!command) return fail('Command is required for a local server.');
        const args = argsInput.value.split('\n').map((l) => l.trim()).filter(Boolean);
        config = {
          type: 'local',
          command: [command, ...args],
          enabled: enabledCb.checked,
        };
        const environment = parsePairLines(envInput.value, '=');
        if (Object.keys(environment).length) config.environment = environment;
        if (cwdInput.value.trim()) config.cwd = cwdInput.value.trim();
      }
      const timeout = timeoutInput.value.trim();
      if (timeout) config.timeout = Number(timeout);
      send({ type: 'saveMcpServer', name, originalName: existingName || undefined, config });
      mcpFormOpenFor = null;
      renderSettings();
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'icon-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => { mcpFormOpenFor = null; renderSettings(); });
    btnRow.appendChild(saveBtn);
    btnRow.appendChild(cancelBtn);
    card.appendChild(btnRow);

    settingsContentEl.appendChild(card);
  }

  // Marketplace grid — a distinct shape (cards in a grid) from the configured-server list
  // above (bordered rows), so "servers you have" and "servers you could add" tell apart at
  // a glance instead of reading as one long undifferentiated list.
  function renderMcpItems(items) {
    if (!mcpResultsEl) return;
    mcpResultsEl.innerHTML = '';
    if (!items.length) { mcpResultsEl.innerHTML = '<div class="muted">No servers found.</div>'; return; }
    const configured = new Set((state.mcp || []).map((s) => s.name));
    const grid = el('div', 'registry-grid');
    items.forEach((item) => {
      const card = el('div', 'registry-card2');
      const head = el('div', 'registry-card2-head');
      const tile = el('span', 'mcp-tile');
      tile.innerHTML = ICON.server;
      const name = el('span', 'rc-name');
      name.textContent = item.name;
      head.append(tile, name);
      const desc = el('div', 'rc-desc');
      desc.textContent = item.description || '';
      const already = configured.has(item.id);
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'rc-add' + (already ? ' added' : '');
      add.textContent = already ? 'Added' : '+ Add';
      add.disabled = already;
      add.addEventListener('click', () => send({ type: 'addMcpServer', item }));
      card.append(head, desc, add);
      grid.appendChild(card);
    });
    mcpResultsEl.appendChild(grid);
  }

  // ---------- handler context (Phase D2: introduce typed boundaries) ----------
  // Message type definitions for handler functions
  interface AssistantStartMessage {
    type: 'assistantStart';
    requestId: string;
    platform?: string;
    model?: string;
  }

  interface AgentStepMessage {
    type: 'agentStep';
    requestId: string;
    label?: string;
  }

  interface ToolStatusMessage {
    type: 'toolStatus';
    requestId: string;
    state: 'running' | 'done' | 'error';
    name: string;
    args: unknown;
    detail?: string;
    toolCallId?: string;
  }

  interface TodosMessage {
    type: 'todos';
    requestId: string;
    todos: Todo[];
    followingPlan?: boolean;
  }

  interface HandlerContext {
    // State maps
    targets: Map<string, Target>;
    startTimes: Map<string, number>;
    statusTimers: Map<string, number>;
    userTargets: Map<string, HTMLElement>;
    currentTurn: HTMLElement | null;
    currentMode: 'plan' | 'agent';
    viewedSessionId: string | null;
    // DOM elements
    thread: HTMLElement;
    // Helper functions
    ensureTarget(requestId: string, platform?: string, model?: string): Target;
    setStatusLabel(requestId: string, text: string, opts?: { force?: boolean; tool?: boolean; done?: boolean }): boolean;
    startStatusTimer(requestId: string): void;
    scrollDown(): void;
    activityFor(name: string, args: unknown): string;
    upsertTool(t: Target, msg: unknown): void;
  }

  // ensureTarget is shared by every extracted handler; do not abstract it until a second
  // concrete responsibility justifies it.
  function createHandlerContext(): HandlerContext {
    return {
      targets,
      startTimes,
      statusTimers,
      userTargets,
      currentTurn,
      currentMode,
      viewedSessionId,
      thread,
      // Helper functions
      ensureTarget,
      setStatusLabel,
      startStatusTimer,
      scrollDown,
      activityFor,
      upsertTool,
    };
  }

  // Message handler functions (Phase D2: typed boundaries)

  // Message types scoped to one session's pane: when one carries a sessionId, the pane-bound
  // state is repointed at that session BEFORE its case body runs. 'switchSession' is included
  // so its body can use the returned `existed` flag.
  const continueButtons = new Map<string, HTMLButtonElement>();
  const PANE_SCOPED = new Set(['autoContinue', 'switchSession', 'userEcho', 'assistantStart', 'agentStep', 'toolStatus', 'todos', 'planData', 'failoverNotice', 'selectionRationale', 'keyRotated', 'assistantMessage', 'assistantChunk', 'workReport', 'planProposed', 'planDiscarded', 'editApproval', 'permissionAsk', 'askUserPrompt', 'askUserDismissed', 'approvalDismissed', 'checkpoint', 'notice', 'error', 'busy']);

  // ---------- inbound messages ----------
  // Diagnostic ring of the last 150 host messages; `__tmLog()` in devtools prints them, which is
  // the only way to tell "host posted nothing" from "webview dropped it".
  const tmMsgLog: Array<Record<string, unknown>> = [];
  (window as any).__tmLog = () => JSON.stringify(tmMsgLog, null, 1);
  window.addEventListener('message', (event) => {
    const msg: RxMessage = event.data;
    tmMsgLog.push({
      t: msg.type,
      r: (msg as any).requestId,
      text: typeof (msg as any).text === 'string' ? (msg as any).text.length : undefined,
      detail: typeof (msg as any).detail === 'string' ? (msg as any).detail.length : undefined,
      reasoning: typeof (msg as any).reasoning === 'string' ? (msg as any).reasoning.length : undefined,
      model: (msg as any).model,
    });
    if (tmMsgLog.length > 150) tmMsgLog.shift();
    if (msg.type === 'assistantMessage') console.log('[tm] assistantMessage textLen=', ((msg as any).text || '').length, 'paused=', !!(msg as any).paused, 'requestId=', (msg as any).requestId);
    let paneCtx = null;
    if (msg.sessionId && PANE_SCOPED.has(msg.type)) paneCtx = activatePane(msg.sessionId);
    switch (msg.type) {
      case 'newModelsAvailable':
        renderNewModelsBar(msg.message);
        break;
      case 'newProvidersAvailable':
        renderNewProvidersBar(msg.message);
        break;
        case 'announcements': {
          announcementsCache = Array.isArray(msg.items) ? msg.items : [];
          announcementsLastUpdated = msg.lastUpdated;
          announcementsUnseenIds = new Set(Array.isArray(msg.unseenIds) ? msg.unseenIds : []);
          announcementsUnseen = typeof msg.unseen === 'number' ? msg.unseen : announcementsUnseenIds.size;
          updateAnnouncementsDot();
          // Reading a tip round-trips through the host, which re-posts the whole feed. Only
          // re-render when the FEED changed — otherwise expanding one card would rebuild the
          // page and collapse every other card the user had opened.
          const key = announcementsFeedKey();
          if (announcementsOpen && key !== announcementsRenderedKey) renderAnnouncements();
          announcementsRenderedKey = key;
          // The composer's headline ticker reads the same cache — refresh it in place.
          refreshTipsStrip();
          break;
        }
        case 'planProgress': {
          // Pane-scoped like 'todos': a background session's plan run must not take over the
          // viewed session's checklist bar.
          const pane = panes.get(msg.sessionId) || createPaneObj(msg.sessionId);
          pane.planState = msg.state && msg.state.status !== 'aborted' ? msg.state : null;
          if (msg.sessionId === viewedSessionId) renderAgentTodoBar();
          break;
        }
      case 'openAnnouncements':
        // Host-driven open (the "new announcement" toast's View button).
        if (!announcementsOpen) toggleAnnouncements(true);
        break;
      case 'config':
        state = msg.config;
        autoApprove = !!state.autoApprove;
        renderAutoApprove();
        rebuildModelPicker();
        updateFooter(msg.usageTotals);
        renderUsageStatsCard(msg.usageTotals && msg.usageTotals.lifetime, msg.usageTotals && msg.usageTotals.retrieval);
        // addCustomEndpoint has no reply of its own — the endpoint it created shows up here, in
        // the next config push. Match it by the name the form submitted, then finish the flow:
        // store the key (if any) and ask the endpoint for its model list.
        if (cfForm && cfForm.phase === 'fetching' && !cfForm.endpointId && cfForm.pendingName) {
          const created = (state.customEndpoints || []).find((ep) => ep.name === cfForm.pendingName);
          if (created) {
            cfForm.endpointId = created.id;
            if ((cfForm.key || '').trim()) send({ type: 'setCustomEndpointKey', id: created.id, key: cfForm.key.trim() });
            send({ type: 'fetchCustomEndpointModels', id: created.id });
          } else {
            // The host rejected it (duplicate name / bad URL — it shows its own warning).
            cfForm.phase = 'form';
            cfForm.error = 'Could not create the endpoint — check the name is unique and the URL is valid.';
          }
        }
        if (settingsOpen) renderSettings();
        // The welcome screen's "N models ready" line is read straight off this config, so it
        // has to be repainted when the config lands (it renders before this arrives at boot).
        {
          const ep = panes.get(viewedSessionId);
          if (ep && ep.el.querySelector('.empty')) { activatePane(viewedSessionId); renderEmpty(); deactivatePane(); }
          else if (!panes.size && thread.querySelector('.empty')) renderEmpty();
        }
        break;
      case 'customEndpointModels':
        // Host finished discovering an endpoint's models — cache and re-render the card.
        fetchedEndpointModels.set(msg.id, { models: msg.models || [], error: msg.error });
        // The add-endpoint form is waiting on exactly this reply: fill in its checklist (all
        // ticked by default — the user came here to add them) or surface why it came back empty.
        if (cfForm && cfForm.endpointId === msg.id && cfForm.phase === 'fetching') {
          cfForm.phase = 'models';
          cfForm.error = msg.error || '';
          cfForm.models = (msg.models || []).map((id) => ({ id, selected: true, tags: [] }));
        }
        if (settingsOpen) renderSettings();
        break;
      case 'userEcho':
        addUserBubble(msg.text, msg.requestId, undefined, undefined, msg.steered);
        if (queuedSends.delete(msg.requestId)) renderQueued();
        break;
      case 'queuedMessage': {
        // 'dropped' = Stop ended the turn the message was waiting on: hand its text back to the
        // composer rather than losing it.
        const q = queuedSends.get(msg.requestId);
        if (msg.state === 'dropped' && q) {
          queuedSends.delete(msg.requestId);
          if (q.sessionId === viewedSessionId && !input.value.trim()) { input.value = q.text; syncComposer(); }
          renderQueued();
        }
        break;
      }
      case 'switchSession': {
        // A pane that already exists (streaming in the background) is just shown — no DOM
        // wipe. Only a brand-new pane replays the persisted transcript. Exception: the host
        // pushes switchSession to the CURRENTLY viewed session after truncating its transcript
        // ("Revert to here"), and that case must wipe before replaying.
        const rebuildInPlace = msg.sessionId === viewedSessionId;
        saveComposer(viewedSessionId); // stash the leaving session's draft/settings
        // First session of the run adopts anything typed before it existed (PENDING_SESSION),
        // so loadComposer below restores that text instead of blanking the box. Only when the
        // session has no draft of its own — a real stored draft always wins.
        if (!viewedSessionId && composerState.has(PENDING_SESSION) && !composerState.has(msg.sessionId)) {
          composerState.set(msg.sessionId, composerState.get(PENDING_SESSION));
        }
        composerState.delete(PENDING_SESSION);
        viewedSessionId = msg.sessionId;
        renderQueued();
        if (settingsOpen) toggleSettings();
        showPane(viewedSessionId);
        // Visiting a session — whether via "+", the history dropdown, or a tab click — is what
        // earns it a spot in the tab strip's working set (see openTabIds above).
        if (!openTabIds.includes(viewedSessionId)) openTabIds.push(viewedSessionId);
        renderSessionTabs(); // move the active-tab highlight now, don't wait for the next sessionList broadcast
        renderChangedBar({ files: [] }); // reset; the host re-sends this session's own bar via postCheckpoints
        renderAgentTodoBar(); // the checklist bar is per session — show this one's, or nothing
        if (rebuildInPlace) {
          activeThreadEl.innerHTML = '';
          currentTurn = null;
          targets.clear();
          userTargets.clear();
          startTimes.clear();
          statusTimers.forEach((id) => clearInterval(id));
          statusTimers.clear();
        }
        if (!paneCtx.existed || rebuildInPlace) {
          (msg.messages || []).forEach((mm) => mm.role === 'user' ? addUserBubble(mm.text, mm.requestId, mm.ts, mm.attachments) : renderAssistantStatic(mm.text, mm.model, mm.ts, mm.secs, { reasoning: mm.reasoning, steps: mm.steps, usage: mm.usage, workReport: mm.workReport, rationale: mm.rationale, requestId: mm.requestId }));
          if (!(msg.messages || []).length) renderEmpty();
        }
        // Context chip reflects the session being entered — its most recent workReport's
        // context telemetry (replay uses the SAME field the live message carried).
        for (let i = (msg.messages || []).length - 1; i >= 0; i--) {
          const mm = msg.messages[i];
          if (mm.role === 'assistant' && mm.workReport) { updateContextChip(mm.workReport); break; }
        }
        loadComposer(viewedSessionId); // restore the entering session's draft/settings
        // Per-view chrome follows the pane just entered: detach button (its busy state may
        // differ per session), tasks badge (cached rows), and a fresh task fetch.
        const entered = panes.get(viewedSessionId);
        bgTasks = entered?.bgTasks ?? [];
        updateTasksBadge();
        updateDetachButton();
        if (entered?.detached) { ensureDetachCard(entered); updateDetachCard(entered); }
        send({ type: 'listBackgroundTasks' });
        scrollDown();
        break;
      }
      case 'popOutClosed': {
        // The pop-out went away (attach button, card, or the tab's X) — every detached pane
        // in THIS view restores its transcript. Idempotent for panes that aren't detached.
        for (const p of panes.values()) if (p.detached) setPaneDetached(p, false);
        break;
      }
      case 'backgroundTasks': {
        // Host-fed rows for one session's registry — store on the pane, render only when it's
        // the viewed one (the request always targets current(), but a switch can interleave).
        const tp = msg.sessionId ? panes.get(msg.sessionId) : null;
        if (tp) tp.bgTasks = msg.tasks || [];
        if (msg.sessionId === viewedSessionId || !msg.sessionId) {
          bgTasks = msg.tasks || [];
          renderTasksPop();
          updateTasksBadge();
        }
        break;
      }
      case 'sessionList': {
        sessionList = msg.sessions || [];
        // Drop any tab whose session was permanently deleted (e.g. via the history
        // dropdown's trash icon) so the working set can't accumulate dead ids.
        openTabIds = openTabIds.filter((id) => sessionList.some((s) => s.id === id));
        renderTabs();
        renderSessionTabs();
        const vp = panes.get(viewedSessionId);
        if (vp && vp.el.querySelector('.empty')) { activatePane(viewedSessionId); renderEmpty(); deactivatePane(); }
        // The BOOT welcome screen sits on `thread` before any pane exists, so the pane-keyed
        // refresh above cannot see it; without this branch it was torn down and rebuilt a beat
        // after load, visibly jumping under the reader.
        else if (!panes.size && thread.querySelector('.empty')) renderEmpty();
        break;
      }
      case 'setInput':
        input.value = msg.text || '';
        syncComposer();
        // "Revert to here" restores the reverted turn's attachments too — otherwise the
        // file just vanishes (its extracted text was only ever embedded into the MODEL's
        // history, never into this composer text, so there was nothing left to show).
        pendingAttachments = msg.attachments ? msg.attachments.slice() : [];
        renderChips();
        input.focus();
        autoGrow();
        // Programmatic value assignment doesn't fire the 'input' event, so recompute
        // the send button's disabled state — otherwise text sits in the box but Send
        // stays disabled (e.g. after a run finished with an empty composer).
        updateSendEnabled();
        break;
      case 'toggleSettings':
        toggleSettings();
        break;
      case 'toggleHistory':
        toggleHistory();
        break;
      case 'assistantStart': {
        const ctx = createHandlerContext();
        handleAssistantStart(ctx, msg);
        // Serving indicator (viewed session only — the composer is singular): shows the model
        // actually serving this turn; a failover re-posts assistantStart with the new model,
        // flipping serving:A → serving:B. Reset happens on busy:false.
        if (!msg.sessionId || msg.sessionId === viewedSessionId) {
          enterServingModel(msg.model || '');
          // The stream is real now — swap the waiting spinner for the stop square.
          if (busy && !streaming) {
            streaming = true;
            paintSendButton();
          }
        }
        break;
      }
      case 'agentStep': {
        const ctx = createHandlerContext();
        handleAgentStep(ctx, msg);
        break;
      }
      case 'todos': {
        // Live task list → same Chain-of-Thought Plan component as planData, mounted once at the
        // top of the flow (t.planEl) and swapped in place as tasks progress.
        const t = ensureTarget(msg.requestId);
        const title = msg.followingPlan ? 'Following the approved plan' : 'Tasks';
        const data = planDataFromTodos(title, msg.todos || []);
        const next = createPlan({ data, mode: 'live' });
        next.classList.add('collapsed'); // the composer's todo bar + sheet carries the live view
        if (t.planEl) t.planEl.replaceWith(next); else t.flow.insertBefore(next, t.flow.firstChild);
        t.planEl = next;
        activePaneObj.todoState = {
          title: msg.followingPlan ? 'Plan' : 'Tasks',
          steps: (msg.todos || []).map((td) => ({ text: td.content, status: td.status === 'completed' ? 'done' : td.status === 'in_progress' ? 'active' : 'pending' })),
        };
        if (msg.sessionId === viewedSessionId) renderAgentTodoBar();
        scrollDown();
        break;
      }
      case 'planData': {
        // Plan progress → mount/swap the Plan component at t.planEl (same slot as 'todos').
        const t = ensureTarget(msg.requestId);
        const next = createPlan({ data: msg.data, mode: 'live' });
        next.classList.add('collapsed');
        if (t.planEl) t.planEl.replaceWith(next); else t.flow.insertBefore(next, t.flow.firstChild);
        t.planEl = next;
        scrollDown();
        break;
      }
      case 'toolStatus': {
        const ctx = createHandlerContext();
        handleToolStatus(ctx, msg);
        // A finished web search contributes its links to the turn's source list.
        if (msg.name === 'webSearch' && msg.state === 'done' && msg.detail) {
          const target = targets.get(msg.requestId);
          addSources(target?.el, parseSearchSources(msg.detail));
        }
        break;
      }
      case 'failoverNotice': {
        // Intentionally silent. Retrying and model failover are internal routing mechanics; the
        // user asked not to see "waiting and retrying…" / "routing to another model" chatter in
        // chat. Still tracked for the tooltip count, but nothing is rendered.
        const t = ensureTarget(msg.requestId);
        t.failoverCount = (t.failoverCount || 0) + 1;
        break;
      }
      case 'selectionRationale': {
        const t = ensureTarget(msg.requestId);
        // Stash the latest scoring rationale on the turn. Agent turns route many times;
        // keep the most recent selection. It surfaces as the served-by chip on the message
        // footer, which is built later at assistantDone. If the footer already exists
        // (rationale arrived late), relabel its chip in place.
        t.rationale = { picked: msg.picked, entries: msg.entries, answered: msg.answered, taskKind: msg.taskKind };
        if (t.servedChip) refreshServedChip(t.servedChip, t.rationale);
        break;
      }
      case 'keyRotated': {
        const t = ensureTarget(msg.requestId);
        if (!t.keyRotEl) {
          t.keyRotEl = document.createElement('div');
          t.keyRotEl.className = 'notice notice-key';
          t.tools.appendChild(t.keyRotEl);
        }
        t.keyRotEl.textContent = `⟳ Key ${msg.keyIndex}/${msg.keyTotal} · ${msg.platformName}`;
        t.keyRotEl.title = `Rate-limited on key ${msg.keyIndex - 1}; rotated to key ${msg.keyIndex} of ${msg.keyTotal} for ${msg.platformName}`;
        scrollDown();
        break;
      }
      case 'sessionTitle': {
        if (msg.sessionId && viewedSessionId && msg.sessionId !== viewedSessionId) break;
        const v = msg.title || '';
        lastTitle = v;
        // Don't clobber the field while the user is actively editing it.
        if (document.activeElement !== titleInput) titleInput.value = v;
        break;
      }
      case 'editApproval': {
        const t = ensureTarget(msg.requestId);
        const del = msg.kind === 'delete';
        const card = document.createElement('div'); card.className = 'tm-approval-card'; card.dataset.id = msg.id;
        const text = document.createElement('p'); text.className = 'tm-approval-text';
        text.appendChild(document.createTextNode(del ? 'This tool wants to delete the file ' : 'This tool wants to apply changes to the file '));
        const code = document.createElement('code'); code.className = 'tm-approval-inline-code'; code.textContent = msg.path;
        text.appendChild(code);
        text.appendChild(document.createTextNode('. Do you approve this action?'));
        card.appendChild(text);
        if (!del) { const hint = document.createElement('div'); hint.className = 'tm-approval-hint'; hint.textContent = 'Review the diff in the editor before deciding.'; card.appendChild(hint); }
        const actions = document.createElement('div'); actions.className = 'tm-approval-actions';
        const no = document.createElement('button'); no.className = 'secondary'; no.textContent = del ? 'Keep' : 'Reject';
        const ok = document.createElement('button'); ok.className = 'primary'; ok.textContent = del ? 'Delete' : 'Approve';
        const decide = (approved) => {
          ok.disabled = no.disabled = true;
          actions.remove();
          card.classList.add(approved ? 'approved' : 'rejected');
          const note = document.createElement('div');
          note.className = 'tm-approval-note';
          note.textContent = approved ? (del ? '✓ Deleted' : '✓ Applied') : (del ? '✗ Kept' : '✗ Rejected');
          card.appendChild(note);
          send({ type: 'editApprovalResponse', id: msg.id, approved, sessionId: msg.sessionId });
        };
        ok.addEventListener('click', () => decide(true));
        no.addEventListener('click', () => decide(false));
        actions.appendChild(no); actions.appendChild(ok);
        card.appendChild(actions);
        t.tools.appendChild(card);
        scrollDown();
        break;
      }
      case 'permissionAsk': {
        const t = ensureTarget(msg.requestId);
        const card = document.createElement('div'); card.className = 'tm-approval-card'; card.dataset.id = msg.id;
        // The host sends a lead-in sentence plus the path/command as `pattern`, rendered as a
        // code chip so the user always sees WHICH file/command is affected.
        const text = document.createElement('p'); text.className = 'tm-approval-text';
        text.appendChild(document.createTextNode((msg.title || 'This tool wants to run') + ' '));
        if (msg.pattern) {
          const code = document.createElement('code'); code.className = 'tm-approval-inline-code';
          code.textContent = Array.isArray(msg.pattern) ? msg.pattern.join(', ') : msg.pattern;
          text.appendChild(code);
          text.appendChild(document.createTextNode('. '));
        }
        text.appendChild(document.createTextNode('Do you approve this action?'));
        card.appendChild(text);
        if (msg.command) {
          const pre = document.createElement('pre'); pre.className = 'tm-approval-command';
          pre.textContent = msg.command;
          card.appendChild(pre);
        }
        if (msg.dangerous) {
          const hint = document.createElement('div'); hint.className = 'tm-approval-hint';
          hint.textContent = 'This command looks destructive, so it asks even with Auto-approve on.';
          card.appendChild(hint);
        }
        const actions = document.createElement('div'); actions.className = 'tm-approval-actions';
        const reject = document.createElement('button'); reject.className = 'secondary'; reject.textContent = 'Reject';
        const always = document.createElement('button'); always.className = 'secondary'; always.textContent = 'Always';
        const once = document.createElement('button'); once.className = 'primary'; once.textContent = 'Approve';
        const decide = (response) => {
          once.disabled = always.disabled = reject.disabled = true;
          actions.remove();
          card.classList.add(response === 'reject' ? 'rejected' : 'approved');
          const note = document.createElement('div');
          note.className = 'tm-approval-note';
          note.textContent = response === 'reject' ? '✗ Rejected' : response === 'always' ? '✓ Allowed (always)' : '✓ Allowed (once)';
          card.appendChild(note);
          send({ type: 'permissionAskResponse', id: msg.id, response, sessionId: msg.sessionId });
        };
        once.addEventListener('click', () => decide('once'));
        always.addEventListener('click', () => decide('always'));
        reject.addEventListener('click', () => decide('reject'));
        actions.appendChild(reject); actions.appendChild(always); actions.appendChild(once);
        card.appendChild(actions);
        t.tools.appendChild(card);
        scrollDown();
        break;
      }
      case 'planProposed': {
        const t = ensureTarget(msg.requestId);
        stopStatusTimer(msg.requestId, true);
        finalizeWork(msg.requestId);
        t.body.innerHTML = '';
        // One Chain-of-Thought-styled Plan component for both states:
        //  - active proposal → mode 'edit' (editable steps + Save & Run / Discuss / Discard)
        //  - replayed/decided → mode 'live' + settled flag (read-only, with status note)
        const settled = msg.discarded ? 'discarded' : msg.deferred ? 'deferred' : undefined;
        const { data, summary } = planDataFromStepText('Plan', msg.steps);
        const plan = createPlan({
          data,
          mode: settled ? 'live' : 'edit',
          settled,
          summary: settled ? undefined : summary,
          decisions: msg.decisions,
          onApprove: (steps) => send({ type: 'approvePlan', requestId: newId(), approved: true, steps }),
          onExecute: (steps) => {
            send({ type: 'executePlan', requestId: newId(), steps });
            // Switching to Agent mode and spinning up the runner takes a moment — say so
            // instead of showing nothing between the click and the first progress state.
            todoSheet.update({ title: 'Plan', steps: [], preparing: true, running: true });
          },
          onDiscard: () => send({ type: 'approvePlan', requestId: newId(), approved: false, steps: '' }),
          onDefer: (steps) => {
            const note = document.createElement('div'); note.className = 'tm-plan-note';
            note.textContent = 'Kept for discussion — edit steps, then Save & Run when ready.';
            t.body.appendChild(note);
            send({ type: 'deferPlan', requestId: msg.requestId, steps });
          },
        });
        t.body.appendChild(plan);
        scrollDown();
        break;
      }
      case 'planDiscarded': {
        // The host rejected this plan — append a "✗ Discarded" note under the matching
        // plan body so the rejected plan stays in the transcript.
        for (const t of targets.values()) {
          if (t.requestId === msg.requestId) {
            const note = document.createElement('div'); note.className = 'plan-discarded';
            note.textContent = '✗ Discarded';
            t.body.appendChild(note);
            scrollDown();
            break;
          }
        }
        break;
      }
      case 'askUserPrompt': {
        // The agent's `askUser` tool. Answering resumes the paused turn via `askUserResponse`
        // (callId → pending promise). 1-4 questions share ONE card; each option is a flat string
        // written "Label — what it means", split into a titled row + description (a question
        // with no options is a free-text row).
        const t = ensureTarget(msg.requestId);
        stopStatusTimer(msg.requestId, true);
        finalizeWork(msg.requestId);
        t.body.innerHTML = '';
        const questions = (Array.isArray(msg.questions) ? msg.questions : []).map((q) => ({
          text: q.question,
          label: q.header,
          multi: !!q.multiSelect,
          options: (Array.isArray(q.options) ? q.options : []).map((o) => {
            const cut = o.indexOf(' — ');
            return cut > 0 ? { title: o.slice(0, cut).trim(), description: o.slice(cut + 3).trim() } : { title: o };
          }),
        }));
        renderQuestionCard(t, {
          questions,
          intro: questions.length > 1 ? 'The agent has a few questions:' : 'The agent has a quick question:',
          callId: msg.callId,
          submitTitle: '✓ Answer submitted',
          dismissTitle: '— skipped —',
          onSubmit: (answers) => send({ type: 'askUserResponse', requestId: msg.requestId, callId: msg.callId, answers: answers.map((a) => a || '(no answer)') }),
          onDismiss: () => send({ type: 'askUserResponse', requestId: msg.requestId, callId: msg.callId, answers: [], cancelled: true }),
        });
        break;
      }
      case 'askUserDismissed': {
        // The host drained this in-flight askUser (e.g. user cancelled or started a new turn).
        // The card is now the unified `.clarify` card tagged with the callId; disable its
        // still-open form (skip if it's already settled — `.done`).
        activeThreadEl.querySelectorAll('.clarify[data-call-id]').forEach((card) => {
          if (card.dataset.callId === msg.callId && !card.classList.contains('done')) {
            card.querySelectorAll('button, textarea, input').forEach((el) => { el.disabled = true; });
            const note = document.createElement('div'); note.className = 'clarify-intro';
            note.textContent = '— skipped —';
            card.appendChild(note);
          }
        });
        break;
      }
      case 'approvalDismissed': {
        // The host force-settled an editApproval/permissionAsk card without a
        // click (e.g. the run already ended) — disable it so a stale click is visibly a no-op
        // instead of silently doing nothing.
        activeThreadEl.querySelectorAll('.tm-approval-card').forEach((card) => {
          if (card.dataset.id === msg.id) {
            const actions = card.querySelector('.tm-approval-actions');
            if (actions) actions.remove();
            card.classList.add(msg.approved ? 'approved' : 'rejected');
            const note = document.createElement('div');
            note.className = 'tm-approval-note';
            note.textContent = msg.approved ? '✓ Auto-approved' : '— run ended —';
            card.appendChild(note);
          }
        });
        break;
      }
      case 'assistantChunk': {
        // Live streaming token — append to the buffer and re-render markdown incrementally.
        // We throttle DOM updates to every 40ms (one rAF cycle) so a fast model doesn't
        // cause layout thrash on every token. The buffer is flushed fully on assistantMessage.
        const t = ensureTarget(msg.requestId);
        t._wasStreamed = true;
        // The model is now synthesizing the answer. Cheap, idempotent write; the guard inside
        // setStatusLabel keeps a running tool's verb from being clobbered mid-tool.
        setStatusLabel(msg.requestId, 'Responding…');
        // Append into the CURRENT text segment of the flow. A tool/reasoning card between
        // text closes the segment (sets currentText=null), so the next token opens a new
        // segment AFTER that card — yielding text → tool → text interleaving in order.
        if (!t.currentText) {
          t.currentText = document.createElement('div');
          t.currentText.className = 'flow-text bubble streaming';
          t.currentText._buf = '';
          t.flow.appendChild(t.currentText);
        }
        const seg = t.currentText;
        seg._buf += msg.text;
        if (!seg._pending) {
          seg._pending = true;
          // Captured now (not read from module state when the rAF fires) — a background
          // session streams continuously, so by the time this callback runs, some OTHER
          // session's message may have repointed activePaneObj/viewedSessionId already.
          const sid = msg.sessionId;
          requestAnimationFrame(() => {
            seg._pending = false;
            seg.innerHTML = '';
            const rendered = renderMarkdown(seg._buf);
            seg.appendChild(rendered);
            // One caret on the true final line (nested lists included) — see appendStreamCursor.
            appendStreamCursor(rendered);
            if (!sid || sid === viewedSessionId) scrollDown();
          });
        }
        break;
      }
      case 'clearDraft': {
        // A tool call arrived in the same step as text that streamed as a tentative reply — that
        // text was narration. Only the segment currently streaming is affected; earlier steps'
        // closed .flow-text divs may hold a real answer and stay.
        const t = ensureTarget(msg.requestId);
        if (t.currentText) {
          // With a reasoning segment named, RE-LABEL the streamed text in place rather than
          // deleting it — the matching reasoning post updates this node, so the thought reads as
          // one stream instead of appearing all at once a moment later.
          const streamedText = msg.reasoningId ? (t.currentText._buf ?? t.currentText.textContent ?? '') : '';
          if (msg.reasoningId && streamedText.trim()) {
            const block = buildReasoningBlock(streamedText, msg.reasoningId, true);
            t.currentText.replaceWith(block);
          } else {
            t.currentText.remove();
          }
          t.currentText = null;
        }
        // The draft just became Chain-of-Thought, so the turn is generating again (nudge
        // continuation pass). Put the label back on the rolling writing verb + caret —
        // otherwise it stays on the stale "Responding…" from the retracted text and the
        // wait for the next pass's first token looks frozen.
        setStatusLabel(msg.requestId, 'Thinking…', { force: true });
        break;
      }
      case 'assistantMessage': {
        const t = ensureTarget(msg.requestId);
        stopStatusTimer(msg.requestId, true);
        // A provider error can land before any text streamed, after finalizeWork removed the
        // empty flow; re-attach it or the reply is an orphan the user only sees after a reload.
        if (t.flow && !t.flow.isConnected && t.el) t.el.appendChild(t.flow);
        // Remove streaming cursor from all text segments
        t.flow.querySelectorAll('.streaming').forEach((el) => el.classList.remove('streaming'));
        // Flush any pending streamed text segment immediately (a queued rAF may not have run).
        if (t.currentText && t.currentText._buf != null) {
          t.currentText.innerHTML = '';
          t.currentText.appendChild(renderMarkdown(t.currentText._buf));
        }
        // Reconcile draft → canonical reply: discard the ephemeral `.flow-text` segments (which
        // included narration streamed alongside tool calls) and render msg.text as the final
        // bubble. Tool cards, reasoning blocks and widgets are not `.flow-text`, so they remain.
        t.flow.querySelectorAll('.flow-text').forEach((el) => el.remove());
        t.currentText = null;
        {
          const seg = document.createElement('div'); seg.className = 'flow-text bubble';
          // If the host sent empty text (e.g. a paused turn, or a reasoning-only turn where the
          // model burned its token budget on thinking and exited before writing prose), render
          // a visible, specific placeholder so the user isn't left with a footer + no reply.
          // The host's own canonical message overrides this whenever it does have text.
          const rawText = (msg.text || '').trim();
          // finishReason makes the placeholder ACCURATE instead of always blaming "token
          // budget": 'length' is real output-budget exhaustion; any other reason (live turns)
          // means the model stopped without answering. Absent = pre-plumbing persisted turns,
          // where the old reasoning-based guess is the best we can do (replay compat).
          const finish = (msg as { finishReason?: string }).finishReason;
          const emptyReplyText = finish === 'length'
            ? '_The model used its full output budget on reasoning and ran out before writing a reply. Try rephrasing the request, or switch to a model that balances reasoning with output._'
            : finish === 'unknown'
              ? '_No model request completed this turn. Check your model keys and selection in **Manage Models & Keys**, then try again._'
              : finish
                ? '_The model stopped without writing a final answer. Try sending again — Auto fails over to the next model, or rephrase the request._'
                : (msg.reasoning && msg.reasoning.length > 0)
                  ? '_The model thought through this but didn\'t produce a final answer — it used its token budget on reasoning and exited before writing a reply. Try rephrasing the request, or switch to a model that balances reasoning with output._'
                  : '_The model didn\'t produce a visible reply for this turn._';
          const placeholderText = !rawText
            ? (msg.paused
                ? '_The model didn\'t produce a final reply before the turn paused. Click **Continue** to resume._'
                : emptyReplyText)
            : rawText;
          seg.appendChild(renderMarkdown(placeholderText));
          t.flow.appendChild(seg);
        }
        // Fold-up 💭 Reasoning disclosure only when no live 🧠 Thinking block already
        // captured it inline — otherwise the same reasoning would show twice. Placed at the
        // top of the flow (it preceded the work).
        if (msg.reasoning && !t.flow.querySelector('.tm-reasoning')) {
          const reasoningBlock = buildReasoningBlock(msg.reasoning, undefined, false);
          reasoningBlock.classList.remove('streaming'); // Static render
          t.flow.insertBefore(reasoningBlock, t.flow.firstChild);
        }
        t.el._copyText = msg.text;
        // The canonical reply bubble is already rendered above (draft → canonical reconciliation).
        t._wasStreamed = false;
        finalizeWork(msg.requestId);
        // Structured work report → ResultCard, mounted after the collapse so it sits BELOW the
        // answer (live). Replay mounts the identical component from entry.workReport.
        let turnFailovers = 0;
        if (t.workReport) {
          const report = t.workReport;
          t.workReport = null;
          turnFailovers = report.telemetry.failovers || 0;
          const card = createResultCard(report, {
            onDiffFile: (p) => send({ type: 'diffCheckpointFile', id: report.checkpointId || '', uri: p }),
          });
          if (card) {
            if (t.flow && t.flow.parentNode) t.flow.appendChild(card);
            else t.el.appendChild(card);
          }
        }
        // The final message carries the model that actually answered — use it as
        // the source of truth so the footer never blanks (e.g. when a forced model
        // failed over before assistantStart could set t.model).
        if (msg.model) t.model = `${msg.platform || ''}/${msg.model}`;
        {
          const startedAt = t.startedAt ?? startTimes.get(msg.requestId);
          const secs = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : null;
          // Failover count comes from the turn's telemetry (single source) — the silent
          // failoverNotice chatter stays hidden, but the reroute shows as an icon-led count.
          const foot = assistantFooter(t.el, {
            model: t.model || '',
            usage: msg.usage,
            duration: secs != null ? fmtDuration(secs) : undefined,
            failovers: turnFailovers > 0 ? turnFailovers : undefined,
          }, Date.now(), msg.requestId, t.rationale);
          t.footActs = foot._acts;
          t.servedChip = foot._servedChip; // so a late-arriving selectionRationale can still relabel the chip
          t.el.appendChild(foot);
        }
        // The run stopped before finishing (step cap or a model dropping out). Offer a
        // one-click resume — it picks up with full memory, so no work is repeated.
        if (msg.paused) {
          const resume = document.createElement('div'); resume.className = 'resume-actions';
          const btn = document.createElement('button'); btn.className = 'primary'; btn.textContent = 'Continue';
          btn.title = 'Resume from where the agent stopped — keeps everything it has done so far';
          btn.addEventListener('click', () => { resume.remove(); send({ type: 'resume', requestId: newId() }); });
          resume.appendChild(btn);
          t.el.appendChild(resume);
          continueButtons.set(msg.sessionId, btn);
        }
        scrollDown();
        break;
      }
      case 'autoContinue': {
        const btn = continueButtons.get(msg.sessionId);
        continueButtons.delete(msg.sessionId);
        if (btn?.isConnected) btn.click();
        break;
      }
      case 'workReport': {
        // The host posts this right BEFORE the paired assistantMessage. Store it on the turn
        // target; the assistantMessage handler mounts the ResultCard AFTER finalizeWork so
        // the DOM order is [collapsed work summary] → [answer text] → [ResultCard] — the same
        // order replay renders, keeping live == replay.
        const t = ensureTarget(msg.requestId);
        t.workReport = msg.report;
        // Context-pressure chip reflects the VIEWED session's most recent request only.
        if (!msg.sessionId || msg.sessionId === viewedSessionId) updateContextChip(msg.report);
        break;
      }
      case 'usageTotals':
        updateFooter(msg.totals);
        renderUsageStatsCard(msg.totals && msg.totals.lifetime, msg.totals && msg.totals.retrieval);
        break;
      case 'checkpoint':
        renderCheckpoint(msg);
        break;
      case 'changedFiles':
        // The pinned "changed files" bar lives in the composer, outside any pane — it only
        // ever reflects the currently VIEWED session (composer/settings intentionally stay
        // singular; see the task notes). Background sessions' changed-file state is re-sent
        // via postCheckpoints() when you switch to them.
        if (!msg.sessionId || msg.sessionId === viewedSessionId) renderChangedBar(msg);
        break;
      case 'insertMention': {
        const caret = input.selectionStart ?? input.value.length;
        const before = input.value.slice(0, caret);
        const after = input.value.slice(caret);
        const sep = before && !/\s$/.test(before) ? ' ' : '';
        const insert = `${sep}@${msg.text} `;
        input.value = before + insert + after;
        const pos = (before + insert).length;
        input.setSelectionRange(pos, pos);
        input.focus();
        syncComposer();
        break;
      }
      case 'attachmentAdded': {
        const att = msg.attachment;
        if (att && att.kind === 'image' && att.dataUrl) {
          // Workspace-picked / host-forwarded images arrive full-resolution — shrink
          // before storing so every downstream hop carries the small version.
          downscaleImageDataUrl(att.dataUrl).then((du) => {
            const shrunk = du !== att.dataUrl;
            pendingAttachments.push(shrunk ? { ...att, dataUrl: du, mime: 'image/jpeg' } : att);
            renderChips();
            warnIfImageUnsupported(att.kind);
          });
        } else {
          pendingAttachments.push(att);
          renderChips();
          warnIfImageUnsupported(att.kind);
          // A PDF the host couldn't extract text from is a scan. Rasterize its pages here
          // (the host can't — see pdfPages.ts) so it travels as ordinary images and ANY
          // vision model can read it, instead of raw bytes only Google forwards.
          if (att && att.kind === 'pdf' && !att.text && att.dataUrl) void renderScannedPdf(att);
        }
        break;
      }
      case 'mentionResults':
        if (acMode === 'mention' && msg.queryId === acQueryId) {
          (msg.items && msg.items.length) ? renderAc(msg.items) : closeAc();
        }
        break;
      case 'grepResults':
        if (acMode === 'grep' && msg.queryId === acQueryId) {
          const items = (msg.items || []).map((it) => ({
            label: `${it.path}:${it.lineNumber}`, detail: it.lineText.trim(),
            kind: 'grep', path: it.path, lineNumber: it.lineNumber,
          }));
          items.length ? renderAc(items) : closeAc();
        }
        break;
      case 'skillCatalog':
        skillCatalog = msg.items || [];
        if (settingsEl && settingsTab === 'skills') renderSkillItems(skillCatalog);
        break;
      case 'skillSearchResults':
        // Ignore a result that a newer keystroke has already superseded.
        if (msg.queryId !== skillSearchId || !skillResultsEl) break;
        if (msg.error) { skillResultsEl.innerHTML = `<div class="muted">Search failed: ${escapeHtml(msg.error)}</div>`; break; }
        renderSkillItems(msg.items || []);
        break;
      case 'mcpRegistryResults':
        if (msg.queryId === mcpSearchId && mcpResultsEl) {
          if (msg.error) mcpResultsEl.innerHTML = '<div class="error">Registry search failed: ' + escapeHtml(msg.error) + '</div>';
          else renderMcpItems(msg.items || []);
        }
        break;
      case 'planExecuting': {
        setPlanExecuting(msg.requestId, msg.executing);
        break;
      }
      case 'setMode': {
        // Host-driven mode switch (e.g. executing an approved plan flips to Agent). Updates the
        // user's actual mode selection, so their next message lands in the new mode too — unlike
        // setPlanExecuting, which is a visual-only pill state.
        if (msg.mode) setMode(msg.mode);
        break;
      }
      case 'notice': {
        clearEmpty();
        const d = document.createElement(msg.action ? 'button' : 'div');
        d.className = 'compact-divider' + (msg.icon ? ' with-icon' : '');
        if (msg.icon) d.innerHTML = ICON[msg.icon] + escapeHtml(msg.text);
        else d.textContent = msg.text;
        if (msg.action?.kind === 'openPlanFile') {
          d.classList.add('compact-divider-link');
          d.addEventListener('click', () => send({ type: 'openPlanFile', uri: msg.action.uri }));
        }
        (currentTurn || activeThreadEl).appendChild(d);
        scrollDown();
        break;
      }
      case 'error': {
        const t = msg.requestId ? ensureTarget(msg.requestId) : null;
        if (msg.requestId) stopStatusTimer(msg.requestId, true);
        // Append into the flow so it lands after the work summary — but only if the flow is
        // still CONNECTED (a mid-stream error can fire before any text, with the flow detached);
        // otherwise the notice vanished until reload. Fall back to t.body.
        const dest = t ? (t.flow && t.flow.isConnected ? t.flow : t.body) : (currentTurn || activeThreadEl);
        // Replace any prior error notice for this turn so a failed retry (e.g. an
        // escalated takeover that also errors) can't stack two identical red marks.
        dest.querySelectorAll('.error-notice').forEach((e) => e.remove());
        // Cross-turn dedup: an identical error within ~5s (the user retrying the same broken
        // thing) replaces the last notice with "Same error (N attempts)" instead of stacking.
        const now = Date.now();
        const last = lastErrorNotice;
        if (last && last.parentNode && (now - last._at) < 5000 && last._text === msg.message) {
          last._count = (last._count || 1) + 1;
          last._at = now;
          last.innerHTML = `${ICON.warning}${escapeHtml(msg.message)} <span class="error-notice-repeat">(repeated ${last._count}×)</span>`;
          scrollDown();
          break;
        }
        const el = document.createElement('div'); el.className = 'error-notice';
        el.innerHTML = `${ICON.warning}${escapeHtml(msg.message)}`;
        el._at = now; el._text = msg.message; el._count = 1;
        lastErrorNotice = el;
        dest.appendChild(el);
        scrollDown();
        break;
      }
      case 'busy': {
        // The composer's Send/Stop button is singular (one composer for the viewed session)
        // — a background session's busy flip must not touch it.
        if (msg.sessionId) { const p = panes.get(msg.sessionId); if (p) p.busy = msg.busy; }
        // A detached pane's card mirrors the live status line — keep it ticking while the turn
        // runs, flip it to "Finished" when busy drops (a queued next turn re-arms the timer).
        const bp = msg.sessionId ? panes.get(msg.sessionId) : activePaneObj;
        if (bp?.detached) {
          if (msg.busy && !bp._detachTimer) bp._detachTimer = setInterval(() => updateDetachCard(bp), 500);
          updateDetachCard(bp);
        }
        if (!msg.busy && (!msg.sessionId || msg.sessionId === viewedSessionId)) send({ type: 'listBackgroundTasks' }); // a turn may have spawned/killed tasks
        updateDetachButton();
        if (!msg.sessionId || msg.sessionId === viewedSessionId) {
          busy = msg.busy;
          // AI Elements' PromptInput submit cycles submitted → streaming → idle. `busy` alone
          // conflated the first two, so the STOP square appeared the instant you pressed send,
          // while the turn was still waiting on the provider — the control claimed a stream that
          // had not started. The spinner covers that gap; assistantStart flips it to the square.
          streaming = false;
          composer.classList.toggle('working', busy);
          updateSendEnabled();
          // Turn lifecycle finally: the serving indicator always returns to the user's pick.
          if (!busy) resetServingModel();
          // Run over → give the agent checklist its terminal state (completed note + dismiss ×)
          // instead of leaving the last mid-run frame pinned above the composer.
          if (!busy) renderAgentTodoBar();
        }
        // Backstop: any run that ended without a terminal message (e.g. plan mode's early
        // return) still flips busy off — clear any lingering live status in THIS message's
        // own session's pane ('busy' is pane-scoped, so `statusTimers` here is that pane's map).
        if (!msg.busy) for (const id of statusTimers.keys()) stopStatusTimer(id, true);
        // The run is over, so nothing may still be "Thinking…": the host settles bursts itself,
        // but a cancel or early return could leave one spinning. This only ADDS a terminal state.
        if (!msg.busy) {
          const pane = msg.sessionId ? panes.get(msg.sessionId) : activePaneObj;
          const root = pane ? pane.el : activeThreadEl;
          root.querySelectorAll('.tm-reasoning.streaming').forEach((block) => settleReasoningBlock(block));
          // Stop drops the host's callbacks, so a tool mid-call never gets its done/error update.
          root.querySelectorAll('.tm-tool-card.running, .tm-tool-card.queued, .tm-tool-group.running').forEach((row) => {
            row.classList.remove('running', 'queued');
            row.classList.add('error');
            row.querySelector('.tm-tool-card-progress')?.remove();
            row.querySelector('.tm-spin-glyph.live')?.replaceWith(toolStateGlyph('error'));
            const hint = row.querySelector('.tm-tool-card-hint');
            if (hint) hint.textContent = 'stopped';
          });
        }
        break;
      }
      case 'clear': {
        // Legacy/no sessionId — clears whichever pane is currently viewed. (Not sent by the
        // host today; kept for bridge.ts compatibility.)
        if (settingsOpen) toggleSettings();
        if (viewedSessionId) activatePane(viewedSessionId);
        activeThreadEl.innerHTML = '';
        currentTurn = null;
        targets.clear();
        userTargets.clear();
        statusTimers.forEach((id) => clearInterval(id));
        statusTimers.clear();
        renderChangedBar({ files: [] }); // drop the review bar with the cleared session
        renderEmpty();
        if (viewedSessionId) deactivatePane();
        break;
      }
    }
    if (paneCtx) deactivatePane();
  });

  // Changed-files review under a command: lists what the agent edited since this
  // message (click a file to diff). Restoring is done via the message's ⟲ revert icon.
  const CP_STATUS = { created: 'A', modified: 'M', deleted: 'D' };
  function renderCheckpoint(msg) {
    const host = userTargets.get(msg.requestId) || (targets.get(msg.requestId) || {}).el;
    if (!host) return;
    let bar = host.querySelector(':scope > .checkpoint');
    const files = msg.files || [];
    if (!files.length) { if (bar) bar.remove(); return; } // nothing changed here anymore
    if (!bar) { bar = document.createElement('div'); bar.className = 'checkpoint'; host.appendChild(bar); }
    bar.innerHTML = '';
    const head = document.createElement('details'); head.className = 'cp-d';
    const sum = document.createElement('summary');
    sum.textContent = `✎ ${files.length} file${files.length > 1 ? 's' : ''} changed`;
    head.appendChild(sum);
    const list = document.createElement('div'); list.className = 'cp-files';
    files.forEach((f) => {
      const row = document.createElement('div'); row.className = 'cp-file';
      const badge = document.createElement('span'); badge.className = 'cp-badge cp-' + f.status;
      badge.textContent = CP_STATUS[f.status] || '?'; badge.title = f.status;
      const name = document.createElement('span'); name.className = 'cp-name'; name.textContent = f.rel;
      row.appendChild(badge); row.appendChild(name);
      row.title = 'Open diff (before this message ↔ current)';
      row.addEventListener('click', () => send({ type: 'diffCheckpointFile', id: msg.id, uri: f.uri }));
      list.appendChild(row);
    });
    head.appendChild(list);
    bar.appendChild(head);
  }

  // Interactive question card behind `askUserPrompt`. Supports multi-question tabs,
  // single/multi-select, a "type your own" input, and an answered recap.
  //   opts: { questions, intro, callId?, submitTitle?, dismissTitle?, onSubmit(answers), onDismiss() }
  function renderQuestionCard(t, opts) {
    const qs = opts.questions;
    const submitTitle = opts.submitTitle || '✓ Answers submitted — resuming…';
    const dismissTitle = opts.dismissTitle || '✗ Dismissed — proceeding with sensible defaults.';
    // Single-select: selected[qi] is a chosen option index (or null); q.options.length is the
    // pseudo-index for "type your own". Multi-select (q.multi): selected[qi] is an array of
    // indices. A question with NO options starts on the "type your own" row so its free-text
    // input shows immediately (a pure free-text ask shouldn't need a click to reveal the box).
    const selected = qs.map((q) => q.multi ? [] : (q.options.length === 0 ? q.options.length : null));
    const custom = qs.map(() => '');
    let cur = 0;

    const card = document.createElement('div'); card.className = 'clarify';
    if (opts.callId) card.dataset.callId = opts.callId;
    const intro = document.createElement('div'); intro.className = 'clarify-intro';
    intro.textContent = opts.intro;
    const tabsEl = document.createElement('div'); tabsEl.className = 'clarify-tabs';
    const qbox = document.createElement('div'); qbox.className = 'clarify-step';
    const nav = document.createElement('div'); nav.className = 'clarify-nav';
    const back = document.createElement('button'); back.type = 'button'; back.className = 'secondary'; back.textContent = 'Back';
    const next = document.createElement('button'); next.type = 'button'; next.className = 'primary'; next.textContent = 'Next →';
    nav.appendChild(back); nav.appendChild(next);
    const meta = document.createElement('div'); meta.className = 'clarify-meta';
    const metaCount = document.createElement('span'); metaCount.className = 'clarify-meta-count';
    const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.className = 'clarify-dismiss'; dismiss.textContent = 'Dismiss';
    meta.appendChild(metaCount); meta.appendChild(document.createTextNode(' · ')); meta.appendChild(dismiss);
    const footer = document.createElement('div'); footer.className = 'clarify-footer';
    footer.appendChild(nav); footer.appendChild(meta);
    // Single-question card (typical for askUserPrompt): the tabs strip and the "1/1" counter
    // are noise — hide the tabs, and updateNav/renderStep skip the counter when there's one Q.
    card.appendChild(intro);
    if (qs.length > 1) card.appendChild(tabsEl);
    card.appendChild(qbox);
    card.appendChild(footer);

    const CUSTOM = (qi) => qs[qi].options.length;
    const isPicked = (qi, oi) => qs[qi].multi ? selected[qi].includes(oi) : selected[qi] === oi;
    const answered = (qi) => {
      if (qs[qi].multi) {
        const sel = selected[qi];
        if (!sel.length) return false;
        return !sel.includes(CUSTOM(qi)) || custom[qi].trim().length > 0;
      }
      return selected[qi] !== null && (selected[qi] !== CUSTOM(qi) || custom[qi].trim().length > 0);
    };
    const isLast = () => cur === qs.length - 1;
    const allAnswered = () => qs.every((q, qi) => answered(qi));
    function updateNav() {
      back.disabled = cur === 0;
      metaCount.textContent = qs.length > 1 ? `${cur + 1}/${qs.length}` : '';
      if (isLast()) { next.textContent = qs.length > 1 ? 'Submit answers' : 'Submit'; next.disabled = !allAnswered(); }
      else { next.textContent = 'Next →'; next.disabled = !answered(cur); }
    }
    function renderTabs() {
      tabsEl.innerHTML = '';
      if (qs.length <= 1) return;
      qs.forEach((q, i) => {
        const tb = document.createElement('button'); tb.type = 'button';
        tb.className = 'clarify-tab' + (i === cur ? ' active' : '') + (answered(i) ? ' done' : '');
        tb.textContent = q.label || `Q${i + 1}`;
        tb.title = q.text;
        tb.addEventListener('click', () => { cur = i; renderStep(); });
        tabsEl.appendChild(tb);
      });
    }
    function choose(oi) {
      if (qs[cur].multi) {
        const sel = selected[cur];
        const idx = sel.indexOf(oi);
        if (idx === -1) sel.push(oi); else sel.splice(idx, 1);
        renderStep();
        return;
      }
      selected[cur] = oi;
      renderStep();
      if (oi !== CUSTOM(cur) && !isLast()) setTimeout(() => { cur++; renderStep(); }, 180);
    }
    function renderStep() {
      renderTabs();
      qbox.innerHTML = '';
      const q = qs[cur];
      const counter = qs.length > 1 ? document.createElement('div') : null;
      if (counter) { counter.className = 'clarify-counter'; counter.textContent = q.label ? `${q.label} · Question ${cur + 1} of ${qs.length}` : `Question ${cur + 1} of ${qs.length}`; }
      const qt = document.createElement('div'); qt.className = 'clarify-q-text'; qt.textContent = q.text;
      const hint = q.multi ? document.createElement('div') : null;
      if (hint) { hint.className = 'clarify-multi-hint'; hint.textContent = 'Select all that apply'; }
      const optsEl = document.createElement('div'); optsEl.className = 'clarify-opts';
      const mkRow = (oi, title, desc) => {
        const row = document.createElement('button'); row.type = 'button';
        row.className = 'clarify-opt' + (isPicked(cur, oi) ? ' selected' : '');
        const num = document.createElement('span'); num.className = 'clarify-opt-num'; num.textContent = `${oi + 1}.`;
        const radio = document.createElement('span'); radio.className = q.multi ? 'clarify-checkbox' : 'clarify-radio';
        const body = document.createElement('span'); body.className = 'clarify-opt-body';
        const tEl = document.createElement('span'); tEl.className = 'clarify-opt-title'; tEl.textContent = title; body.appendChild(tEl);
        if (desc) { const dEl = document.createElement('span'); dEl.className = 'clarify-opt-desc'; dEl.textContent = desc; body.appendChild(dEl); }
        row.appendChild(num); row.appendChild(radio); row.appendChild(body);
        row.addEventListener('click', () => choose(oi));
        optsEl.appendChild(row);
      };
      q.options.forEach((opt, oi) => mkRow(oi, opt.title, opt.description));
      mkRow(CUSTOM(cur), q.options.length ? 'Type your own answer' : 'Your answer', '');
      if (isPicked(cur, CUSTOM(cur))) {
        const inp = document.createElement('input'); inp.type = 'text'; inp.className = 'clarify-custom';
        inp.placeholder = 'Type your answer…'; inp.value = custom[cur];
        inp.addEventListener('input', () => { custom[cur] = inp.value; updateNav(); renderTabs(); });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); next.click(); } });
        optsEl.appendChild(inp);
        setTimeout(() => inp.focus(), 0);
      }
      if (counter) qbox.appendChild(counter);
      qbox.appendChild(qt);
      if (hint) qbox.appendChild(hint);
      qbox.appendChild(optsEl);
      updateNav();
      scrollDown();
    }
    function markClarifyDone(title, answers) {
      card.classList.add('done');
      card.innerHTML = '';
      const h = document.createElement('div'); h.className = 'clarify-intro'; h.textContent = title;
      card.appendChild(h);
      if (answers) {
        const recap = document.createElement('div'); recap.className = 'clarify-recap';
        qs.forEach((q, qi) => {
          const row = document.createElement('div'); row.className = 'clarify-recap-row';
          const ql = document.createElement('span'); ql.className = 'clarify-recap-q'; ql.textContent = (q.label || (qs.length > 1 ? `Q${qi + 1}` : 'You')) + ':';
          const al = document.createElement('span'); al.className = 'clarify-recap-a'; al.textContent = answers[qi];
          row.appendChild(ql); row.appendChild(al);
          recap.appendChild(row);
        });
        card.appendChild(recap);
      }
      // Relocate the settled card into t.flow so it renders BEFORE any work the resumed turn
      // streams next (t.flow sits before t.body in the DOM — see ensureTarget). Applies to
      // both sources: a plan clarify starts a new run, a tool question resumes the paused turn,
      // and either way subsequent output lands in t.flow.
      t.flow.appendChild(card);
      scrollDown();
    }
    back.addEventListener('click', () => { if (cur > 0) { cur--; renderStep(); } });
    next.addEventListener('click', () => {
      if (!isLast()) { if (answered(cur)) { cur++; renderStep(); } return; }
      if (!allAnswered()) return;
      const answers = qs.map((q, qi) => {
        if (q.multi) {
          return selected[qi].map((oi) => oi === CUSTOM(qi) ? custom[qi].trim() : q.options[oi].title).filter(Boolean).join(', ');
        }
        return selected[qi] === CUSTOM(qi) ? custom[qi].trim() : q.options[selected[qi]].title;
      });
      markClarifyDone(submitTitle, answers);
      opts.onSubmit(answers);
    });
    dismiss.addEventListener('click', () => {
      markClarifyDone(dismissTitle, null);
      opts.onDismiss();
    });

    renderStep();
    t.body.appendChild(card);
    scrollDown();
    return card;
  }

  // Pinned "changed files" review bar above the composer (Cursor/Kilo-style). Shows
  // every file edited this session; collapse the list, click a file to diff it, or
  // undo all the edits. Collapsed state persists across re-renders.
  let changedBarCollapsed = false;
  /** Dismissible "new models added" banner above the composer. The host only sends this
   *  once per model (see checkForNewModels in settingsStore.ts), so closing it is a plain
   *  hide — it won't reappear until the catalog actually gains something new. */
  function renderNewModelsBar(message) {
    const bar = $('#new-models-bar');
    if (!bar) return;
    bar.innerHTML = '';
    const head = document.createElement('div'); head.className = 'cb-head';
    const icon = document.createElement('span'); icon.className = 'cb-icon';
    icon.innerHTML = ICON.bell;
    const title = document.createElement('span'); title.className = 'cb-title';
    title.textContent = message;
    const manage = document.createElement('button'); manage.className = 'cb-action';
    manage.textContent = 'Manage Models';
    manage.addEventListener('click', () => { toggleSettings(); bar.classList.add('hidden'); });
    const close = document.createElement('button'); close.className = 'cb-close'; close.textContent = '×';
    close.title = 'Dismiss';
    close.addEventListener('click', () => { bar.classList.add('hidden'); });
    head.appendChild(icon); head.appendChild(title); head.appendChild(manage); head.appendChild(close);
    bar.appendChild(head);
    bar.classList.remove('hidden');
  }

  /** Live plan-execution banner (first-class plan runner): shows step progress while
   *  running, a Resume button while paused (window reload interrupted the run), and a
   *  terminal summary when done/failed. The step checklist itself renders through the
   *  normal todos path; this bar carries only run status. */
  function renderPlanProgress(state) {
    if (!state || state.status === 'aborted') { todoSheet.update(null); return; }
    const status = state.status || 'done';
    const steps = (state.steps || []).map((st, i) => ({
      text: st.text,
      status: st.status === 'done' ? 'done'
        : st.status === 'failed' ? 'failed'
        : status === 'running' && i === state.currentStep ? 'active'
        : 'pending',
    }));
    const done = steps.filter((s) => s.status === 'done').length;
    const total = steps.length;
    const currentStep = Math.min((state.currentStep ?? 0) + 1, Math.max(total, 1));
    todoSheet.update({
      title: 'Plan',
      steps,
      running: status === 'running',
      paused: status === 'paused',
      finished: status !== 'running' && status !== 'paused',
      note: status === 'failed' ? `Plan stopped — a step failed verification (${done}/${total} done)`
        : status === 'done' ? `Plan completed (${done}/${total} steps)`
        : status === 'paused' ? `Paused at step ${currentStep}/${total} (${done} done)`
        : undefined,
    });
  }

  /** Dismissible "new providers available" banner — same one-shot, dismiss-on-close
   *  contract as renderNewModelsBar. The host sends it once per newly-registered provider. */
  function renderNewProvidersBar(message) {    const bar = $('#new-providers-bar');
    if (!bar) return;
    bar.innerHTML = '';
    const head = document.createElement('div'); head.className = 'cb-head';
    const icon = document.createElement('span'); icon.className = 'cb-icon';
    icon.innerHTML = ICON.bell;
    const title = document.createElement('span'); title.className = 'cb-title';
    title.textContent = message;
    const manage = document.createElement('button'); manage.className = 'cb-action';
    manage.textContent = 'Manage Providers';
    manage.addEventListener('click', () => { toggleSettings(); bar.classList.add('hidden'); });
    const close = document.createElement('button'); close.className = 'cb-close'; close.textContent = '×';
    close.title = 'Dismiss';
    close.addEventListener('click', () => { bar.classList.add('hidden'); });
    head.appendChild(icon); head.appendChild(title); head.appendChild(manage); head.appendChild(close);
    bar.appendChild(head);
    bar.classList.remove('hidden');
  }

  /** Tips & announcements — a full page (blog-style list) opened by the composer "i" icon.
   *  Data arrives via the 'announcements' OutMessage from ChatViewProvider.fetchAnnouncements()
   *  and is cached here; opening the page with no cache asks the host to fetch on demand. */
  let announcementsCache = [];
  let announcementsLastUpdated;
  /** Unseen count from the host — drives the badge on the toolbar icon. */
  let announcementsUnseen = 0;
  /** Which specific tips are unread, so each card can carry its own NEW badge. Opening the
   *  page does NOT clear these: a tip counts as read once its card is expanded (or the user
   *  hits "Mark all read"), so the badge keeps pointing at what's actually new. */
  let announcementsUnseenIds = new Set();
  let announcementsOpen = false;
  /** Identity of the feed the page was last built from — see the 'announcements' handler. */
  let announcementsRenderedKey = '';
  const announcementsEl = () => $('#announcements-page');

  /** Content fingerprint of the feed: ids + titles + the worker's last-updated stamp. Read
   *  state deliberately isn't part of it — marking a tip read must not rebuild the page. */
  function announcementsFeedKey() {
    return announcementsCache.map((a) => `${a.id}:${a.title}`).join('|') + '#' + (announcementsLastUpdated || '');
  }

  function updateAnnouncementsDot() {
    const n = announcementsUnseen;
    // The whole "i" button in the prompt input takes the unseen accent colour, not just the
    // 7px dot — a tinted icon is visible at a glance where a corner dot isn't.
    const btn = $('#btn-announcements');
    if (btn) {
      btn.classList.toggle('has-unseen', n > 0);
      btn.setAttribute('aria-label', n > 0
        ? `Tips & announcements — ${n} unread`
        : 'Tips & announcements');
    }
    const dot = $('#an-dot');
    if (!dot) return;
    dot.classList.toggle('hidden', n <= 0);
    dot.classList.toggle('an-dot-count', n > 1);
    dot.textContent = n > 1 ? (n > 9 ? '9+' : String(n)) : '';
  }

  /** Mark one tip read (card expanded) — optimistic locally, persisted host-side. */
  function markTipRead(id) {
    if (!announcementsUnseenIds.has(id)) return;
    announcementsUnseenIds.delete(id);
    announcementsUnseen = Math.max(0, announcementsUnseen - 1);
    updateAnnouncementsDot();
    refreshTipsStrip();
    send({ type: 'markAnnouncementsSeen', ids: [id] });
  }

  function markAllTipsRead() {
    announcementsUnseenIds = new Set();
    announcementsUnseen = 0;
    updateAnnouncementsDot();
    send({ type: 'markAnnouncementsSeen' });
    renderAnnouncements();
    refreshTipsStrip();
  }

  function toggleAnnouncements(force) {
    announcementsOpen = typeof force === 'boolean' ? force : !announcementsOpen;
    const page = announcementsEl();
    if (!page) return;
    page.classList.toggle('active', announcementsOpen);
    thread.classList.toggle('hidden', announcementsOpen);
    composer.classList.toggle('hidden', announcementsOpen);
    if (settingsOpen) { settingsOpen = false; settingsEl.classList.remove('active'); }
    if (announcementsOpen) {
      renderAnnouncements();
      // Refresh from the worker every time the page opens.
      send({ type: 'getAnnouncements' });
    }
    updateAnnouncementsDot();
  }

  function renderAnnouncements() {
    const page = announcementsEl();
    if (!page) return;
    announcementsRenderedKey = announcementsFeedKey();
    page.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'settings-bar an-bar';
    const head = document.createElement('span');
    head.className = 'an-head';
    head.innerHTML = `<b class="an-head-ic">${ICON.info}</b><span class="an-head-text">`
      + `<span class="an-head-title">Tips &amp; Announcements</span>`
      + `<span class="an-head-sub">What's new in TierMux</span></span>`;
    const actions = document.createElement('span');
    actions.className = 'an-bar-actions';
    if (announcementsUnseen > 0) {
      const readAll = document.createElement('button');
      readAll.className = 'secondary an-readall';
      readAll.textContent = 'Mark all read';
      readAll.addEventListener('click', () => markAllTipsRead());
      actions.appendChild(readAll);
    }
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'ghost-btn';
    back.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg><span>Back to chat</span>';
    back.addEventListener('click', () => toggleAnnouncements(false));
    actions.appendChild(back);
    bar.appendChild(head); bar.appendChild(actions);
    page.appendChild(bar);

    const list = announcementsCache;
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'an-empty';
      empty.textContent = 'No tips right now. Check back later.';
      page.appendChild(empty);
      return;
    }

    const feed = document.createElement('div');
    feed.className = 'an-feed';
    list.forEach((it, i) => {
      const unread = announcementsUnseenIds.has(it.id);
      const card = document.createElement('details');
      card.className = 'an-card' + (unread ? ' unread' : '');
      // Newest tip starts open so the page reads like an article, not a wall of rows.
      if (i === 0) card.open = true;
      const sum = document.createElement('summary');
      sum.className = 'an-card-title';
      const t = document.createElement('span');
      t.className = 'an-card-title-text';
      t.textContent = it.title || 'Untitled';
      sum.appendChild(t);
      if (unread) {
        const pill = document.createElement('span');
        pill.className = 'an-new-pill';
        pill.textContent = 'NEW';
        sum.appendChild(pill);
      }
      card.appendChild(sum);
      if (it.details) {
        const d = document.createElement('div');
        d.className = 'an-card-details md';
        // Tips are authored as markdown by the operator — **bold**, _italic_, lists, links,
        // `code` and headings all render through the same sink as chat messages (which
        // escapes raw HTML), so a tip can read like a blog post without being an XSS hole.
        d.appendChild(renderMarkdown(it.details));
        card.appendChild(d);
      }
      // Expanding a card is what counts as reading it — that's what clears the dot.
      card.addEventListener('toggle', () => {
        if (!card.open) return;
        card.classList.remove('unread');
        const pill = sum.querySelector('.an-new-pill');
        if (pill) pill.remove();
        markTipRead(it.id);
      });
      if (card.open) markTipRead(it.id);
      feed.appendChild(card);
    });
    page.appendChild(feed);

    if (announcementsLastUpdated) {
      const foot = document.createElement('div');
      foot.className = 'an-updated';
      foot.textContent = `Last updated ${announcementsLastUpdated}`;
      page.appendChild(foot);
    }
  }

  /** Color family for a file extension's tile in the changed-files bar — scannable at a
   *  glance (code/data/style/...) without shipping per-language icon assets. */
  function extTileClass(rel) {
    const base = rel.split('/').pop() || '';
    const ext = (base.includes('.') ? base.split('.').pop() : '').toLowerCase();
    if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return 'code';
    if (['json', 'yaml', 'yml', 'toml', 'lock'].includes(ext)) return 'data';
    if (['css', 'scss', 'less', 'sass'].includes(ext)) return 'style';
    if (['md', 'mdx', 'txt', 'rst'].includes(ext)) return 'text';
    if (['py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'php'].includes(ext)) return 'lang';
    if (['html', 'htm', 'xml', 'svg', 'vue'].includes(ext)) return 'markup';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico'].includes(ext)) return 'img';
    return 'misc';
  }

  function renderChangedBar(msg) {
    const bar = $('#changed-bar');
    if (!bar) return;
    const files = (msg && msg.files) || [];
    if (!files.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
    bar.innerHTML = '';
    bar.classList.toggle('collapsed', changedBarCollapsed);
    const head = document.createElement('div'); head.className = 'cb-head';
    const chevron = document.createElement('button'); chevron.className = 'cb-chevron';
    chevron.innerHTML = ICON.chevron; chevron.title = changedBarCollapsed ? 'Expand' : 'Collapse';
    const title = document.createElement('span'); title.className = 'cb-title';
    // Header total (Cursor-style): "✎ 4 edited · +37 −12" when stats are available.
    const totAdd = files.reduce((n, f) => n + (f.added || 0), 0);
    const totDel = files.reduce((n, f) => n + (f.removed || 0), 0);
    const hasStats = files.some((f) => f.added != null || f.removed != null);
    title.textContent = `✎ ${files.length} edited` + (hasStats ? ` · +${totAdd} −${totDel}` : '');
    title.title = 'Files TierMux edited this session — click one to open its diff';
    const toggle = () => {
      changedBarCollapsed = !changedBarCollapsed;
      bar.classList.toggle('collapsed', changedBarCollapsed);
      chevron.title = changedBarCollapsed ? 'Expand' : 'Collapse';
    };
    chevron.addEventListener('click', toggle);
    title.addEventListener('click', toggle); title.style.cursor = 'pointer';
    const undo = document.createElement('button'); undo.className = 'cb-action';
    undo.textContent = 'Undo all'; undo.title = 'Restore all changed files to before this session’s edits';
    undo.addEventListener('click', () => send({ type: 'restoreCheckpoint', id: msg.id }));
    const close = document.createElement('button'); close.className = 'cb-close'; close.textContent = '×';
    close.title = 'Hide (reappears on the next change)';
    close.addEventListener('click', () => { bar.classList.add('hidden'); });
    head.appendChild(chevron); head.appendChild(title); head.appendChild(undo); head.appendChild(close);
    const list = document.createElement('div'); list.className = 'cb-files';
    files.forEach((f) => {
      const chip = document.createElement('button'); chip.className = 'cb-file';
      const base = f.rel.split('/').pop() || '';
      const ext = (base.includes('.') ? base.split('.').pop() : '').toLowerCase().slice(0, 4);
      const tile = document.createElement('span');
      tile.className = 'cb-ext ' + extTileClass(f.rel);
      tile.textContent = ext || '·';
      tile.title = f.rel;
      const badge = document.createElement('span'); badge.className = 'cb-badge cp-' + f.status;
      badge.textContent = CP_STATUS[f.status] || '?';
      const name = document.createElement('span'); name.className = 'cb-name';
      name.textContent = f.rel.split('/').pop();
      if (f.added != null || f.removed != null) {
        const stat = document.createElement('span'); stat.className = 'cb-stat';
        stat.innerHTML = `<span class="cb-add">+${f.added || 0}</span><span class="cb-del">−${f.removed || 0}</span>`;
        stat.title = `${f.added || 0} added, ${f.removed || 0} removed`;
        chip.appendChild(stat);
      }
      chip.title = `${f.rel} — open diff`;
      chip.appendChild(tile); chip.appendChild(badge); chip.appendChild(name);
      chip.addEventListener('click', () => send({ type: 'diffCheckpointFile', id: msg.id, uri: f.uri }));
      list.appendChild(chip);
    });
    bar.appendChild(head); bar.appendChild(list);
    bar.classList.remove('hidden');
  }

  /** Footer usage summary as stat chips (tokens / requests / saved / context). Every chip
   *  carries a word, not just a number; a container query drops the labels in a narrow panel.
   *  Context gets a meter — it is the only live, actionable value here. */
  function updateFooter(totals) {
    if (!totals) return;
    const chips = [];
    const lt = totals.lifetime;
    const hasUsage = lt && (lt.totalTokens > 0 || lt.totalRequests > 0 || lt.estimatedSavingsUsd > 0);
    if (hasUsage) {
      chips.push({
        icon: ICON.chip, label: 'tokens', value: fmtCompact(lt.totalTokens),
        title: `${fmtTokens(lt.totalTokens)} tokens used across all sessions, all time`,
      });
      chips.push({
        icon: ICON.send, label: lt.totalRequests === 1 ? 'request' : 'requests', value: fmtCompact(lt.totalRequests),
        title: `${(lt.totalRequests || 0).toLocaleString()} model requests sent, all time`,
      });
      if (lt.estimatedSavingsUsd > 0) {
        chips.push({
          icon: ICON.check, label: 'saved', value: fmtUsd(lt.estimatedSavingsUsd),
          title: `Roughly ${fmtUsd(lt.estimatedSavingsUsd)} not spent — what this usage would have cost at flagship-model pricing, versus $0 on free tiers`,
        });
      }
    }
    if (totals.context && totals.context.window) {
      const t = totals.context.tokens, w = totals.context.window;
      const pct = Math.min(100, Math.round((t / w) * 100));
      chips.push({
        icon: ICON.compress, label: 'context', value: `${pct}%`, meter: pct, warn: pct > 70,
        title: `This conversation fills ${pct}% of the model's memory (${fmtTokens(t)} of ${fmtTokens(w)} tokens).`
          + (pct > 70 ? ' Older turns get condensed as it approaches 100%.' : ''),
      });
    }
    const footer = $('#footer');
    footer.innerHTML = chips.length
      ? chips.map((c) => {
          const meter = c.meter != null
            ? `<span class="fc-meter" aria-hidden="true"><span class="fc-meter-fill" style="width:${c.meter}%"></span></span>`
            : `<span class="fc-icon">${c.icon}</span>`;
          return `<span class="footer-chip${c.warn ? ' warn' : ''}" title="${escapeHtml(c.title)}">`
            + meter
            + `<span class="fc-value">${escapeHtml(c.value)}</span>`
            + `<span class="fc-label">${escapeHtml(c.label)}</span></span>`;
        }).join('')
      : '<span class="footer-chip footer-empty">No usage yet</span>';
  }

  // Render the "Usage data" card inside the Others tab. Safe to call before
  // the user opens the tab — looks up the element by id and bails if missing.
  let lastLifetime = { totalTokens: 0, totalRequests: 0, estimatedSavingsUsd: 0 };
  let lastRetrieval = null;
  function renderUsageStatsCard(lifetime, retrieval) {
    if (lifetime) lastLifetime = lifetime;
    if (retrieval !== undefined) lastRetrieval = retrieval;
    const el = document.getElementById('usage-stats-card');
    if (!el) return;
    const lt = lastLifetime;
    el.innerHTML = '';

    // The only relationship this data supports is composition (reasoning ⊂ total tokens);
    // lifetime counters are not a time series, so a trend line would fabricate history.
    const total = lt.totalTokens || 0;
    const reasoning = Math.min(lt.totalReasoningTokens || 0, total);
    const other = Math.max(0, total - reasoning);
    const reasoningPct = total > 0 ? reasoning / total : 0;
    const CIRC = 2 * Math.PI * 27; // matches the r=27 circle below
    const dash = reasoningPct * CIRC;

    const top = document.createElement('div');
    top.className = 'usage-top';
    const donut = document.createElement('div');
    donut.className = 'usage-donut';
    donut.innerHTML = `<svg viewBox="0 0 64 64">
        <circle class="track" cx="32" cy="32" r="27"></circle>
        <circle class="fill" cx="32" cy="32" r="27" stroke-dasharray="${dash.toFixed(1)} ${(CIRC - dash).toFixed(1)}"></circle>
      </svg>
      <div class="usage-donut-center"><span class="v">${fmtTokens(total)}</span><span class="l">tokens</span></div>`;
    top.appendChild(donut);

    const legend = document.createElement('div');
    legend.className = 'usage-legend';
    if (reasoning > 0) {
      legend.innerHTML += `<div class="usage-legend-row"><span class="sw reasoning"></span>Reasoning<span class="n">${fmtTokens(reasoning)}</span></div>`;
    }
    legend.innerHTML += `<div class="usage-legend-row"><span class="sw other"></span>${reasoning > 0 ? 'Other' : 'Total'}<span class="n">${fmtTokens(other)}</span></div>`;
    legend.innerHTML += `<div class="usage-tiles-mini">
        <div class="usage-tile-mini"><span class="v">${lt.totalRequests || 0}</span><span class="l">Requests</span></div>
        <div class="usage-tile-mini"><span class="v">${fmtUsd(lt.estimatedSavingsUsd || 0)}</span><span class="l">Est. saved</span></div>
      </div>`;
    top.appendChild(legend);
    el.appendChild(top);

    if (lt.firstRecordedAt) {
      const since = document.createElement('div'); since.className = 'usage-since';
      since.textContent = `Tracking since ${new Date(lt.firstRecordedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`;
      el.appendChild(since);
    }

    // Per model — one line per model, most tokens first, share bar against the top row. A bar
    // list rather than more donut wedges: five or six models are already unreadable as a pie,
    // and one more model here is one more line. Rows arrive only once addRequest has recorded
    // something, so a fresh install shows nothing here instead of an empty header.
    const models = (lt.byModel || []).filter((m) => m && m.totalTokens > 0);
    if (models.length) {
      const hdr = document.createElement('div'); hdr.className = 'usage-stat-hdr'; hdr.textContent = 'Per model'; el.appendChild(hdr);
      // Per-model filter — a live search over the rows below (matches provider too, since a
      // row's text is "Provider/model"). Rebuilt with the card on every usageTotals refresh,
      // matching how the providers/MCP tab searches behave (2026-09-05).
      const filter = document.createElement('input');
      filter.type = 'text';
      filter.className = 'settings-search usage-model-filter';
      filter.placeholder = 'Filter models…';
      filter.setAttribute('aria-label', 'Filter the per-model usage list');
      el.appendChild(filter);
      const top = models[0].totalTokens;
      const list = document.createElement('div'); list.className = 'usage-models';
      for (const m of models) {
        const row = document.createElement('div'); row.className = 'usage-model-row';
        row.title = `${m.model} — ${fmtTokens(m.totalTokens)} tokens over ${m.requests} request${m.requests === 1 ? '' : 's'}`;
        const share = top > 0 ? Math.max(2, Math.round((m.totalTokens / top) * 100)) : 0;
        row.innerHTML =
          `<span class="um-name">${escapeHtml(m.model)}</span>` +
          `<span class="usage-bar-track um-bar"><span class="usage-bar-fill neutral" style="width:${share}%"></span></span>` +
          `<span class="um-tok">${escapeHtml(fmtTokens(m.totalTokens))}</span>` +
          `<span class="um-usd">${m.estimatedSavingsUsd > 0 ? escapeHtml(fmtUsd(m.estimatedSavingsUsd)) : '—'}</span>`;
        list.appendChild(row);
      }
      filter.addEventListener('input', () => {
        const q = filter.value.trim().toLowerCase();
        list.querySelectorAll('.usage-model-row').forEach((row) => {
          row.style.display = !q || row.textContent.toLowerCase().includes(q) ? '' : 'none';
        });
      });
      el.appendChild(list);
    }

    // Retrieval quality — horizontal bars read at a glance; the old plain number rows made
    // three near-identical percentages (cache hit, symbol index, bundle cache) hard to
    // compare without reading every digit.
    const bar = (label, pct, opts) => {
      opts = opts || {};
      const row = document.createElement('div');
      row.className = 'usage-bar-row' + (opts.sub ? ' sub' : '');
      const head = document.createElement('div');
      head.className = 'usage-bar-head';
      const lbl = document.createElement('span'); lbl.className = 'lbl'; lbl.textContent = label;
      head.appendChild(lbl);
      if (opts.badge) {
        const b = document.createElement('span');
        b.className = 'usage-badge ' + opts.badge.cls;
        b.textContent = opts.badge.text;
        head.appendChild(b);
      }
      const val = document.createElement('span'); val.className = 'val'; val.textContent = pct + '%';
      head.appendChild(val);
      row.appendChild(head);
      const track = document.createElement('div'); track.className = 'usage-bar-track';
      const fill = document.createElement('div');
      fill.className = 'usage-bar-fill ' + (opts.fillCls || 'neutral');
      fill.style.width = Math.min(100, Math.max(0, pct)) + '%';
      track.appendChild(fill);
      row.appendChild(track);
      el.appendChild(row);
    };

    // Retrieval quality section — only shown after ≥3 agent requests
    if (lastRetrieval && lastRetrieval.totalRequests >= 3) {
      const hdr = document.createElement('div'); hdr.className = 'usage-stat-hdr'; hdr.textContent = 'Retrieval quality'; el.appendChild(hdr);
      const symbolRate = lastRetrieval.symbolHitRate || 0;
      const cacheRate = lastRetrieval.cacheHitRate || 0;
      const hitRate = symbolRate + cacheRate;
      const kpi = hitRate >= 80 ? { cls: 'good', text: 'Good' } : hitRate >= 60 ? { cls: 'ok', text: 'OK' } : { cls: 'poor', text: 'Poor' };
      bar('Cache hit rate', hitRate, { badge: kpi, fillCls: hitRate >= 80 ? 'good' : hitRate >= 60 ? 'ok' : 'poor' });
      bar('Symbol index', symbolRate, { sub: true });
      bar('Bundle cache', cacheRate, { sub: true });
      const grepRate = lastRetrieval.grepRate || 0;
      const grepKpi = grepRate <= 20 ? { cls: 'good', text: '✓ Low' } : { cls: 'poor', text: '✗ High' };
      bar('Grep fallback', grepRate, { badge: grepKpi, fillCls: grepRate <= 20 ? 'good' : 'poor' });

      const sampled = document.createElement('div'); sampled.className = 'usage-stat-row';
      sampled.innerHTML = `<span class="lbl">Requests sampled</span><span class="val">${lastRetrieval.totalRequests}</span>`;
      el.appendChild(sampled);
    }

    // Reset the clear button label if it was in "Clearing…" state.
    const btn = document.getElementById('usage-clear-btn');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Clear usage data';
    }
  }

  renderEmpty();
  send({ type: 'ready' });
})();
