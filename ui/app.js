// airecall dashboard — vanilla JS, no external requests.
const $ = (s, el = document) => el.querySelector(s);

// Per-run API key from the server, delivered in the URL fragment (#k=…), never sent over the wire.
let TOKEN = '';
try { TOKEN = sessionStorage.getItem('airecall.k') || ''; } catch {}
{
  const km = /^#k=([A-Za-z0-9_-]{20,})(?:&(.*))?$/.exec(location.hash);
  if (km) {
    TOKEN = km[1];
    try { sessionStorage.setItem('airecall.k', TOKEN); } catch {}
    // drop the key from the address bar; keep an optional route (#k=<key>&<project>/<tab>)
    history.replaceState(null, '', location.pathname + location.search + (km[2] ? '#' + km[2] : ''));
  }
}
async function api(url, init = {}) {
  const headers = { ...(init.headers || {}), 'x-airecall-token': TOKEN };
  if (init.body) headers['content-type'] = 'application/json';
  const r = await fetch(url, { ...init, headers, credentials: 'omit' });
  if (r.status === 401) {
    document.body.innerHTML = '<div class="done"><h2>Link expired</h2><p class="muted">Open the dashboard from the link printed by <code>airecall ui</code> (it carries a one-time key).</p></div>';
    throw new Error('unauthorized');
  }
  return r;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const TOOL_LABEL = { claude: 'Claude Code', 'copilot-cli': 'Copilot CLI', 'vscode-copilot': 'VS Code Copilot', codex: 'Codex', gemini: 'Gemini CLI' };
const TOOL_SHORT = { claude: 'Claude', 'copilot-cli': 'Copilot', 'vscode-copilot': 'VS Code', codex: 'Codex', gemini: 'Gemini' };

const state = {
  projects: [],
  q: '',
  filters: new Set(),
  selected: null,
  detail: null,
  tab: 'overview',
  results: null, // search results from /api/search, or null when not searching
  pick: false, // pick mode: choosing a project ends the server and hands the path to the terminal
  output: null, // go --print / --path
  sort: 'lastActive',
  view: 'project', // 'project' | 'stats'
  statsDays: 30,
};
try { state.sort = localStorage.getItem('airecall.sort') || 'lastActive'; } catch {}

const SORTS = {
  lastActive: (a, b) => b.lastActive - a.lastActive,
  name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  cost: (a, b) => b.totals.costUSD - a.totals.costUSD || b.lastActive - a.lastActive,
  tokens: (a, b) => b.totals.inputTokens + b.totals.outputTokens - (a.totals.inputTokens + a.totals.outputTokens) || b.lastActive - a.lastActive,
  sessions: (a, b) => b.totals.sessions - a.totals.sessions || b.lastActive - a.lastActive,
  prompts: (a, b) => b.promptCount - a.promptCount || b.lastActive - a.lastActive,
  memory: (a, b) => b.memoryCount - a.memoryCount || b.lastActive - a.lastActive,
};

// ---------- data ----------
async function load(refresh = false) {
  // returns after the project list is rendered
  $('#refresh').classList.add('spin');
  try {
    // a rescan also re-checks which AI CLIs are installed (PATH is read on each /api/config)
    if (refresh) await api('/api/config').then((r) => r.json()).then((c) => { if (Array.isArray(c.tools)) applyCatalog(c.tools); applyTerminal(c); }).catch(() => {});
    const r = await api('/api/projects' + (refresh ? '?refresh=1' : ''));
    const data = await r.json();
    state.projects = data.projects;
    $('#scan-info').textContent = `${data.projects.length} projects · scanned in ${data.durationMs} ms`;
    if (data.errors?.length) toast('Some sources failed: ' + data.errors.join('; '));
    renderChips();
    renderList();
    loadGlobal();
    let hash = '';
    try { hash = decodeURIComponent(location.hash.slice(1)); } catch {} // a bad % escape: start on the list
    const [hid, htab, hsess] = hash.split('/');
    if (hid === 'stats') showStats(Number(htab) || 0);
    else if (hid === 'health') showHealth(htab === undefined ? 30 : Number(htab) || 0);
    else if (hid === 'more') showMore();
    else if (hid === 'skills') showSkills();
    else if (hid === 'memory') showMemory(htab);
    else if (hid === 'setup') showMemory('setup');
    else if (hid === 'discover' && !refresh) showDiscover();
    else if (hid === 'new' && !refresh) showNewProject();
    else if (hid === 'summary' && !refresh) showSummary();
    else {
      if (hid === 'trace' && htab && hsess && !refresh) {
        state.tab = 'sessions';
        select(htab, false).then(() => state.detail && showTrace(state.detail, hsess));
        return;
      }
      if (hid === 'handoff' && htab && !refresh) { state.tab = 'overview'; select(htab, false).then?.(() => showHandoff(state.detail)); return; }
      if (htab) state.tab = htab;
      if (hid && state.projects.some((p) => p.id === hid)) select(hid, false);
      else if (state.selected) select(state.selected, false);
    }
  } catch (e) {
    $('#scan-info').textContent = 'scan failed';
    toast(String(e));
  } finally {
    $('#refresh').classList.remove('spin');
  }
}

async function select(id, push = true) {
  state.selected = id;
  state.view = 'project';
  pressNav();
  if (push) setHash();
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', String(el.dataset.id === id)));
  $(`.item[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  document.querySelector('.app').classList.add('has-detail');
  const r = await api('/api/projects/' + encodeURIComponent(id));
  if (!r.ok) return;
  state.detail = await r.json();
  if (state.selected === id) renderDetail();
}

// ---------- filters ----------
const FILTERS = [
  { id: 'running', label: '● running', test: (p) => p.running },
  { id: 'memory', label: 'has memory', test: (p) => p.memoryCount > 0 },
  { id: 'claude', label: 'Claude', test: (p) => p.tools.includes('claude') },
  { id: 'copilot-cli', label: 'Copilot CLI', test: (p) => p.tools.includes('copilot-cli') },
  { id: 'vscode-copilot', label: 'VS Code', test: (p) => p.tools.includes('vscode-copilot') },
  { id: 'codex', label: 'Codex', test: (p) => p.tools.includes('codex') },
  { id: 'gemini', label: 'Gemini CLI', test: (p) => p.tools.includes('gemini') },
  { id: 'missing', label: 'folder missing', test: (p) => !p.exists },
];

function visible() {
  const passes = (p) => [...state.filters].every((f) => FILTERS.find((x) => x.id === f).test(p));
  if (state.results) {
    const byId = new Map(state.projects.map((p) => [p.id, p]));
    return state.results.map((r) => byId.get(r.id)).filter((p) => p && passes(p));
  }
  return state.projects.filter(passes).sort(SORTS[state.sort] ?? SORTS.lastActive);
}

let searchSeq = 0;
let searchTimer;
function onQuery(q) {
  state.q = q;
  clearTimeout(searchTimer);
  if (q.trim().length < 2) {
    state.results = null;
    renderList();
    return;
  }
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    const r = await api('/api/search?q=' + encodeURIComponent(q.trim()));
    const data = await r.json();
    if (seq !== searchSeq) return; // a newer query finished first
    state.results = data.results;
    renderList();
  }, 150);
}

function highlight(text) {
  const terms = state.q.trim().split(/\s+/).filter(Boolean).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!terms.length) return esc(text);
  // match the plain text, escape each piece: a term never lands inside an entity like &amp;
  return String(text ?? '').split(new RegExp(`(${terms.join('|')})`, 'gi')).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
}

function renderChips() {
  $('#chips').innerHTML = FILTERS.map((f) => {
    const n = state.projects.filter(f.test).length;
    if (!n) return '';
    return `<button class="chip" data-f="${f.id}" aria-pressed="${state.filters.has(f.id)}">${esc(f.label)} <span class="n">${n}</span></button>`;
  }).join('');
}

// ---------- list ----------
function renderList() {
  const list = visible();
  const hitsById = new Map((state.results ?? []).map((r) => [r.id, r.hits]));
  $('#list').innerHTML =
    list
      .map(
        (p) => `
    <li class="item ${p.exists ? '' : 'missing'}" role="option" data-id="${esc(p.id)}" aria-selected="${p.id === state.selected}">
      <div class="row1">
        ${p.running ? '<span class="dot" title="session running"></span>' : ''}
        <span class="name">${esc(p.name)}</span>
        <span class="when" title="${p.lastActive ? new Date(p.lastActive).toLocaleString() : ''}">${
          state.sort === 'cost' ? (p.totals.costUSD ? '$' + p.totals.costUSD.toFixed(2) : '—')
          : state.sort === 'tokens' ? compact(p.totals.inputTokens + p.totals.outputTokens)
          : rel(p.lastActive)}</span>
      </div>
      <div class="path">${esc(p.display)}</div>
      ${hitsById.get(p.id)?.length
        ? hitsById.get(p.id).slice(0, 2).map((h) => `<div class="hit"><span class="hk">${esc(h.kind)}</span> ${highlight(h.snippet)}</div>`).join('')
        : p.headline ? `<div class="head">${esc(p.headline)}</div>` : ''}
      <div class="meta">
        ${p.tools.map((t) => `<span class="badge ${t}">${TOOL_SHORT[t]}</span>`).join('')}
        ${p.memoryCount ? `<span class="badge mem">${p.memoryCount} memory</span>` : ''}
        ${p.exists ? '' : '<span class="badge bad">missing</span>'}
      </div>
    </li>`,
      )
      .join('') || '<li class="muted small" style="padding:16px">No matches</li>';
}

// ---------- detail ----------
function renderDetail() {
  const p = state.detail;
  const claudeSessions = p.sessions.filter((s) => s.tool === 'claude');
  const tokens = p.totals.inputTokens + p.totals.outputTokens;
  const tabs = [
    ['overview', 'Overview', ''],
    ['sessions', 'Sessions', p.sessions.length],
    ['memory', 'Memory', p.memory.length],
    ['prompts', 'Prompts', p.promptCount],
    ['files', 'Agent files', p.instructions.length],
    ['skills', 'Skills', usedSkillCount(p)],
    ...(p.todos.length || p.plans.length ? [['plans', 'Plans & todos', p.todos.length + p.plans.length]] : []),
  ];
  if (!tabs.some(([id]) => id === state.tab)) state.tab = 'overview';
  const headline = p.sessions.find((s) => s.title && s.title !== '(running now)')?.title ?? p.memory.find((m) => m.type === 'project')?.description;

  $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row">
      <div>
        <h2>${esc(p.name)}</h2>
        <div class="path">${esc(p.display)}</div>
      </div>
      <div class="actions">
        ${!p.exists ? `
        <button class="btn primary" data-act="recover" title="The folder is gone. If you moved or renamed it, point AI Recall at where it is now: its sessions, memory and settings follow it.">Recover</button>
        <button class="btn danger" data-act="clean" title="Delete what the AI tools still keep about this folder: sessions, memory, settings, prompt history. Shows everything first; Undo puts it back.">Delete</button>` : `
        ${resumeButtons(p)}
        ${continueMenu(p)}
        <div class="menu">
          <button class="btn" data-act="menu" aria-haspopup="menu" aria-expanded="false">Open ▾</button>
          <div class="menu-list right" role="menu" hidden>
            <button class="menu-item" role="menuitem" data-act="open" data-app="folder">Open Folder <span class="muted small">${state.platform === 'darwin' ? 'Finder' : state.platform === 'win32' ? 'Explorer' : 'file manager'}</span></button>
            <button class="menu-item" role="menuitem" data-act="open" data-app="shell">Open Terminal in Folder <span class="muted small">${esc(termLabel())}</span></button>
            <button class="menu-item" role="menuitem" data-act="open" data-app="vscode">Open in VS Code</button>
          </div>
        </div>
        <div class="menu">
          <button class="btn" data-act="menu" aria-haspopup="menu" aria-expanded="false" title="Move or clean up this project" aria-label="More actions">⋯</button>
          <div class="menu-list right" role="menu" hidden>
            ${state.pick && projectResume(p) ? '<button class="menu-item" role="menuitem" data-act="copy-resume">Copy resume command</button>' : ''}
            <button class="menu-item" role="menuitem" data-act="move" title="Move this project to another folder: its Claude Code sessions and memory, and the folder itself if you want. Shows what will change first; Undo puts it back.">Move to…</button>
            ${p.sessions.some((s) => !s.archived && state.cleanable?.includes(s.tool)) ? '<button class="menu-item" role="menuitem" data-act="archive" title="Take conversations out of their tools into the archive: a readable copy and the exact files. AI Recall keeps listing them; Put back makes them resumable again.">Archive conversations…</button>' : ''}
            <button class="menu-item" role="menuitem" data-act="clean" title="Delete sessions (all or some), agent folders in the project (.claude, .codex…) and what the AI tools keep about this folder in your home folder. Shows everything first; Undo puts it back.">Clean up…</button>
            ${p.tools.length > 1 ? p.tools.map((t) => `<button class="menu-item" role="menuitem" data-act="clean" data-tool="${esc(t)}" title="Delete only ${esc(TOOL_LABEL[t] ?? t)}'s sessions and what it keeps about this folder in your home folder. The project folder and the other tools are left alone. Shows everything first; Undo puts it back."><span>Delete ${esc(TOOL_LABEL[t] ?? t)} data…</span></button>`).join('') : ''}
          </div>
        </div>`}
      </div>
    </div>
    ${headline ? `<p class="headline">${esc(headline)}</p>` : ''}
    <div class="tags">
      ${p.tools.map((t) => `<span class="badge ${t}">${TOOL_LABEL[t]}</span>`).join('')}
      ${p.exists ? '' : '<span class="badge bad">folder missing</span>'}
      ${p.sessions.some((s) => s.running) ? '<span class="badge ok">● session running</span>' : ''}
      ${p.git?.branch ? `<span class="tag">⎇ ${esc(p.git.branch)}</span>` : ''}
      ${p.git?.remote ? `<span class="tag">${esc(p.git.remote.replace(/^https?:\/\/|\.git$/g, ''))}</span>` : ''}
    </div>
    ${factsRow(p)}
    <div class="stats">
      ${stat('Sessions', p.totals.sessions, claudeSessions.length < p.totals.sessions ? `${claudeSessions.length} Claude` : 'transcripts kept')}
      ${stat('Prompts', fmt(p.promptCount), 'all time (history)')}
      ${stat('Memory', p.memory.length, Object.entries(countBy(p.memory, (m) => m.type ?? 'other')).map(([k, v]) => `${v} ${k}`).join(' · '))}
      ${tokens ? stat('Tokens', compact(tokens), `${compact(p.totals.outputTokens)} out · incl. cache`) : ''}
      ${p.totals.costUSD ? stat('Cost', '≈ $' + p.totals.costUSD.toFixed(2), 'API-price equivalent') : ''}
    </div>
    <nav class="tabs" role="tablist">
      ${tabs.map(([id, label, n]) => `<button class="tab" role="tab" data-tab="${id}" aria-selected="${state.tab === id}">${label}${n !== '' ? `<span class="n">${fmt(n)}</span>` : ''}</button>`).join('')}
    </nav>
    <section class="pane" id="pane">${renderPane(p)}</section>
  </div>`;
}

function renderPane(p) {
  switch (state.tab) {
    case 'memory':
      return memoryPane(p);
    case 'sessions':
      return sessionsPane(p);
    case 'prompts':
      return promptsPane(p);
    case 'files':
      return filesPane(p);
    case 'plans':
      return plansPane(p);
    case 'skills':
      queueMicrotask(() => loadSkills(p.id));
      return '<div id="skills-body"><p class="muted">Loading skills…</p></div>';
    default:
      return overviewPane(p);
  }
}

function overviewPane(p) {
  const lastSession = p.sessions[0];
  const resumable = p.sessions.filter((s) => s.resume); // server-validated commands only
  const recent = p.prompts.filter((x) => !/^[/!]/.test(x.text) && x.text.trim().length > 3).slice(0, 5);
  const projectMem = p.memory.filter((m) => m.type === 'project').slice(0, 4);
  const feedback = p.memory.filter((m) => m.type === 'feedback');

  return `
    ${lastSession ? `
      <h3 class="section-title">Where you left off</h3>
      <div class="card left-off">
        <div class="lo-head">
          <div class="rr-main">
            <div class="s-title">${esc(lastSession.title ?? lastSession.firstPrompt ?? lastSession.id)}</div>
            <div class="s-sub">${TOOL_LABEL[lastSession.tool]} · ${rel(lastSession.end ?? lastSession.start)}${lastSession.branch ? ' · ⎇ ' + esc(lastSession.branch) : ''}${lastSession.userMessages ? ` · ${lastSession.userMessages} message${lastSession.userMessages === 1 ? '' : 's'}` : ''}</div>
          </div>
        </div>
        ${lastSession.lastPrompt || recent[0] ? `<div class="lo-you"><span class="who">You</span> ${esc(trunc(lastSession.lastPrompt ?? recent[0].text, 300))}</div>` : ''}
        ${lastSession.lastReply ? `
          <div class="lo-reply">
            <div class="who">${esc(TOOL_LABEL[lastSession.tool])} replied${lastSession.lastReplyAt ? ` <span class="faint">· ${rel(lastSession.lastReplyAt)}</span>` : ''}</div>
            <div class="md">${md(lastSession.lastReply)}</div>
          </div>` : ''}
      </div>` : ''}

    ${resumable.length ? `
      <h3 class="section-title">Resume a session <span class="faint" style="text-transform:none;letter-spacing:0">· ${resumable.length} of ${p.sessions.length}${resumable.length > 1 ? ', newest first' : ''}</span></h3>
      <div class="card resume-list">
        ${resumable.slice(0, 8).map((s, i) => `
          <div class="resume-row">
            <div class="rr-main">
              <div class="s-title">${s.running ? '<span class="dot" style="display:inline-block;margin-right:6px"></span>' : ''}${esc(s.title ?? s.firstPrompt ?? s.id)}</div>
              <div class="s-sub"><span class="badge ${s.tool}">${TOOL_SHORT[s.tool]}</span> ${rel(s.end ?? s.start)}${s.branch ? ' · ⎇ ' + esc(s.branch) : ''}${s.userMessages ? ` · ${s.userMessages} msg` : ''}</div>
              ${s.lastReply ? `<div class="rr-reply" title="Last lines of the agent's last reply">${esc(tail(plain(s.lastReply), 220))}</div>` : ''}
            </div>
            <div class="rr-btns">
              ${state.pick
                ? `<button class="btn ${i === 0 ? 'primary' : ''}" data-act="choose" data-session="${esc(s.id)}" title="${state.output ? 'Print the selection in your terminal' : 'Close this page and resume this session in the terminal you started airecall from'}">${pickLabel()}</button>`
                : `<button class="btn" data-act="copy" data-text="${esc(s.resume)}" title="Copy the command that resumes this session">Copy</button>`}
              ${state.output ? '' : `<button class="btn" data-act="open" data-app="terminal" data-session="${esc(s.id)}" title="Open a new terminal window and resume this session there">New window</button>`}
              ${delBtn(s, '')}
            </div>
          </div>`).join('')}
        ${resumable.length > 8 ? `<div class="s-sub" style="padding:8px 14px">${resumable.length - 8} older — see the Sessions tab</div>` : ''}
      </div>
      ${state.pick && !state.output ? '<p class="note">“Resume here” runs the agent in the terminal you started airecall from and closes this page. “New window” opens another terminal and keeps this page open.</p>' : ''}` : ''}

    ${projectMem.length ? `
      <h3 class="section-title">Project memory</h3>
      <div class="mem-grid">${projectMem.map(memCard).join('')}</div>` : ''}

    ${feedback.length ? `
      <h3 class="section-title">Rules you gave the agent</h3>
      <div class="card" style="padding:6px 16px">
        ${feedback.map((m) => `<div class="todo"><span class="st st-in_progress">!</span><div><div>${esc(m.description ?? m.name)}</div><div class="s-sub mono">${esc(m.name)}</div></div></div>`).join('')}
      </div>` : ''}

    ${recent.length ? `
      <h3 class="section-title">Recent prompts</h3>
      <ul class="timeline card" style="padding:4px 16px">${recent.map(promptLi).join('')}</ul>` : ''}`;
}

function memCard(m) {
  const t = m.type ?? 'other';
  return `
    <details class="card mem">
      <summary>
        <span class="mtype t-${esc(t)}">${esc(t)}</span>
        <span class="mname">${esc(m.name)}</span>
        <span class="mtime">${rel(m.mtime)}</span>
        ${m.description ? `<span class="mdesc">${esc(m.description)}</span>` : ''}
      </summary>
      ${m.tool === 'claude' && m.name !== 'MEMORY.md' ? `<div class="mem-actions"><button class="btn small del-btn" data-act="del-mem" data-name="${esc(m.name)}" title="Move this note to the recycle bin and take its line out of MEMORY.md. Restore puts both back.">Delete</button></div>` : ''}
      <div class="md">${md(m.content)}</div>
    </details>`;
}

function memoryPane(p) {
  if (!p.memory.length) return empty('No memory files for this project.', 'Claude Code stores them in ~/.claude/projects/<encoded-path>/memory/.');
  const groups = countBy(p.memory, (m) => m.type ?? 'other');
  // known types first, then any other type a memory file names (none are hidden)
  const known = ['index', 'project', 'feedback', 'user', 'reference'];
  const order = [...known, ...Object.keys(groups).filter((t) => !known.includes(t) && t !== 'other').sort(), 'other'];
  return order
    .filter((t) => groups[t])
    .map((t) => `<h3 class="section-title">${esc(t)} · ${groups[t]}</h3><div class="mem-grid">${p.memory.filter((m) => (m.type ?? 'other') === t).map(memCard).join('')}</div>`)
    .join('');
}

function sessionsPane(p) {
  if (!p.sessions.length) return empty('No session transcripts kept.', 'Claude Code deletes transcripts after cleanupPeriodDays (default 30). Prompt history is still shown under Prompts.');
  return `
    <div class="card table-wrap">
      <table class="wide">
        <thead><tr><th>Session</th><th>Tool</th><th>When</th><th class="num">Msgs</th><th class="num">Tool calls</th><th class="num">Tokens</th><th class="num">Cost</th><th></th></tr></thead>
        <tbody>
          ${p.sessions
            .map((s) => {
              const tok = s.tokens ? s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheWrite : 0;
              return `<tr>
                <td>
                  <div class="s-title">${s.running ? '<span class="dot" style="display:inline-block;margin-right:6px"></span>' : ''}${esc(s.title ?? '(untitled)')}${s.archived ? ' <span class="badge" style="--c:var(--faint)" title="Transcript deleted by the agent; summary kept by airecall">archived</span>' : ''}</div>
                  ${s.firstPrompt && s.firstPrompt !== s.title ? `<div class="s-sub">${esc(trunc(s.firstPrompt, 140))}</div>` : ''}
                  ${s.lastReply ? `<div class="rr-reply" title="Last lines of the agent's last reply">${esc(tail(plain(s.lastReply), 220))}</div>` : ''}
                  <div class="s-sub mono">${esc(s.id)}${s.branch ? ' · ⎇ ' + esc(s.branch) : ''}${s.models?.length ? ' · ' + esc(s.models.join(', ')) : ''}${s.linesAdded ? ` · +${s.linesAdded}/−${s.linesRemoved ?? 0}` : ''}${s.cliVersion ? ' · v' + esc(s.cliVersion) : ''}</div>
                  ${sessionSignals(s)}
                </td>
                <td><span class="badge ${s.tool}">${TOOL_SHORT[s.tool]}</span></td>
                <td style="white-space:nowrap" title="${s.start ? new Date(s.start).toLocaleString() : ''}">${rel(s.end ?? s.start)}<div class="s-sub">${dur(s.start, s.end)}</div></td>
                <td class="num">${s.userMessages ?? '—'}</td>
                <td class="num">${s.toolCalls ?? '—'}</td>
                <td class="num">${tok ? compact(tok) : '—'}</td>
                <td class="num" title="${s.costUSD ? 'recorded by the agent' : 'estimated at API list prices'}">${s.cost ? (s.costUSD ? '' : '≈ ') + '$' + s.cost.toFixed(2) : '—'}</td>
                <td>${resumeCmd(p, s) && !s.archived
                  ? state.pick
                    ? `<button class="btn small primary" data-act="choose" data-session="${esc(s.id)}">${pickLabel()}</button>`
                    : `<button class="btn small" data-act="copy" data-text="${esc(resumeCmd(p, s))}">Copy resume</button>`
                  : ''}${s.archived && s.archive ? `<span class="tag" title="${esc(s.archive)}">archived</span> <button class="btn small" data-act="ar-read" data-dir="${esc(s.archive)}" title="Read the archived conversation">Read</button> <button class="btn small" data-act="ar-restore" data-dir="${esc(s.archive)}" title="Copy it back into ${esc(TOOL_LABEL[s.tool] ?? s.tool)}, so you can resume it again">Put back</button>` : ''}${!state.output && resumeCmd(p, s) && !s.archived ? ` <button class="btn small" data-act="open" data-app="terminal" data-session="${esc(s.id)}" title="Open a new terminal window and resume this session there">New window</button>` : ''}${s.traceable ? ` <button class="btn small" data-act="trace" data-session="${esc(s.id)}" title="Each request with its model and tool calls: time, tokens, cost, failures">Timeline</button>` : ''}${delBtn(s)}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div><div id="viewer"></div>`;
}

/** Failures, loops and commits under a session row. */
function sessionSignals(s) {
  const st = Object.values(s.toolStats ?? {});
  const fails = st.reduce((n, x) => n + (x.errors || 0), 0), denied = st.reduce((n, x) => n + (x.denied || 0), 0);
  const bits = [];
  if (fails) bits.push(`<span class="sig bad" title="Tool calls that failed">${fails} failed tool call${fails === 1 ? '' : 's'}</span>`);
  if (denied) bits.push(`<span class="sig warn" title="Tool calls denied by you or a permission rule">${denied} denied</span>`);
  if (s.maxRepeat?.count >= 5) bits.push(`<span class="sig warn" title="${esc(s.maxRepeat.detail ?? '')}">same ${esc(s.maxRepeat.tool)} call ${s.maxRepeat.count}× in a row</span>`);
  const used = Object.entries(s.skills?.used ?? {}).sort((a, b) => b[1].agent + b[1].you - (a[1].agent + a[1].you));
  if (used.length) bits.push(`<span class="sig skill" title="Skills this session used (called by the agent, or /name you typed)">skills: ${used.slice(0, 4).map(([n, u]) => esc(n) + (u.agent + u.you > 1 ? ' ×' + (u.agent + u.you) : '')).join(', ')}${used.length > 4 ? ` +${used.length - 4}` : ''}</span>`);
  if (s.skills?.offered) bits.push(`<span class="sig faint" title="Skills Claude Code listed for the agent in this session, and roughly how many tokens that list took">${s.skills.offered} skills offered · ~${compact(s.skills.listTokens || 0)} tokens</span>`);
  if (s.commits?.length) bits.push(`<span class="sig" title="${esc(s.commits.map((c) => [c.hash?.slice(0, 9), c.subject].filter(Boolean).join(' ')).join('\n'))}">${s.commits.length} commit${s.commits.length === 1 ? '' : 's'}: ${esc(trunc(s.commits.at(-1).subject ?? s.commits.at(-1).hash ?? '', 60))}</span>`);
  return bits.length ? `<div class="sigs">${bits.join('')}</div>` : '';
}

// ---------- session timeline (agent tracing) ----------
const ms2 = (ms) => (ms == null ? '' : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`);
async function showTrace(p, sessionId) {
  $('#viewer').innerHTML = '<div class="card viewer"><p class="muted" style="padding:12px 16px">Reading the transcript…</p></div>';
  const r = await api(`/api/trace?id=${encodeURIComponent(p.id)}&session=${encodeURIComponent(sessionId)}`).catch(() => null);
  if (!r?.ok) return void ($('#viewer').innerHTML = '<div class="card viewer"><p class="muted" style="padding:12px 16px">No timeline for this session.</p></div>');
  const t = await r.json();
  state.trace = t;
  renderTrace(30);
  $('#viewer').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function renderTrace(show) {
  const t = state.trace;
  const turns = t.turns.slice(-show);
  const fails = (u) => u.spans.filter((s) => s.error).length;
  $('#viewer').innerHTML = `<div class="card viewer trace">
    <header><span>Timeline · ${esc(trunc(t.title ?? t.id, 60))} · ${t.turns.length} request${t.turns.length === 1 ? '' : 's'} · ≈ ${usd(t.cost)}</span><button class="btn small" data-act="close-viewer">Close</button></header>
    ${t.turns.length > turns.length ? `<button class="btn small more" data-act="trace-more">Show ${Math.min(30, t.turns.length - turns.length)} earlier requests</button>` : ''}
    ${turns.map((u, i) => {
      const dur = Math.max(1, u.end - u.start);
      return `<details class="turn" ${i === turns.length - 1 ? 'open' : ''}>
        <summary><span class="t-when mono">${esc(new Date(u.start).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))}</span><span class="t-prompt">${esc(trunc(u.prompt, 160))}</span><span class="t-meta">${ms2(u.end - u.start)} · ≈ ${usd(u.cost)}${fails(u) ? ` · <b class="bad-text">${fails(u)} failed</b>` : ''}${u.interrupted ? ' · interrupted' : ''}</span></summary>
        <div class="wf">${u.spans.map((s) => {
          const left = ((s.start - u.start) / dur) * 100, width = Math.max(0.6, (((s.end ?? s.start) - s.start) / dur) * 100);
          const cls = s.error ? 'err' : s.denied ? 'den' : s.kind;
          const label = s.kind === 'llm' ? `${esc(s.name)}${s.tokens ? ` <span class="muted">out ${compact(s.tokens.output)}</span>` : ''}` : `<b>${esc(s.name)}</b> <span class="muted">${esc(trunc(s.detail ?? '', 70))}</span>`;
          return `<div class="wf-row ${cls}" title="${esc([s.kind === 'llm' ? s.model : s.detail, s.result].filter(Boolean).join('\n'))}"><div class="wf-label">${s.subagent ? '<span class="muted">↳ </span>' : ''}${label}</div><div class="wf-track"><span style="left:${Math.min(left, 99.4)}%;width:${Math.min(width, 100 - Math.min(left, 99.4))}%"></span></div><div class="wf-dur">${s.end != null ? ms2(s.end - s.start) : '—'}${s.error ? ' ✗' : s.denied ? ' ⊘' : ''}</div></div>`;
        }).join('')}</div>
        ${u.reply ? `<div class="rr-reply t-reply">${esc(tail(plain(u.reply), 400))}</div>` : ''}
      </details>`;
    }).join('')}
  </div>`;
}

// ---------- sidebar header buttons: one view at a time ----------
function pressNav(id) {
  for (const b of ['stats-btn', 'health-btn', 'skills-btn', 'more-btn']) $('#' + b).setAttribute('aria-pressed', String(b === id));
  if (id !== 'memory') document.querySelectorAll('#global-list button').forEach((b) => b.removeAttribute('aria-current'));
}

// ---------- more: discover CLIs, about, command line tips, shortcuts ----------
const REPO = 'https://github.com/vladcioaba/airecall';
const AGENT_SNIPPET = 'AI Recall (airecall) shows my past AI coding sessions, read-only and local. airecall history --period last-week: what I worked on, as Markdown. airecall search "<words>" --period 3m: past prompts, memory and sessions. airecall health: failing tools and MCP servers. Add --json for data; airecall help lists the rest.';
const MORE_KEYS = [['/', 'search projects'], ['↑ ↓', 'move between projects'], ['r', 'rescan'], ['s', 'usage & cost'], ['h', 'agent health'], ['k', 'skills'], ['m', 'memory report'], ['?', 'this page'], ['Esc', 'leave search · close a dialog']];
const MORE_CMDS = [
  ['airecall help', 'every command, ranges and examples'],
  ['airecall summarize last-month', 'an AI tool writes up a period of your work'],
  ['airecall history --period last-week', 'what you worked on, as Markdown'],
  ['airecall skills --removable', 'skills you could remove, and why'],
  ['airecall skills --updates', 'plugins and skill checkouts with a newer version on disk'],
  ['airecall memory', 'memory notes: which reach the agent, are opened, and seem to help'],
  ['airecall health', 'failing tools, MCP servers, loops, alerts'],
  ['airecall check', 'exit code 1 when an alert fires (for cron or CI)'],
  ['airecall export --format otel > traces.json', 'sessions as OpenTelemetry traces'],
];
function showMore() {
  state.view = 'more';
  state.selected = null;
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', 'false'));
  pressNav('more-btn');
  document.querySelector('.app').classList.add('has-detail');
  history.replaceState(null, '', '#more');
  const tools = state.tools ?? [];
  const installed = tools.filter((t) => t.installed === true).length;
  $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row"><div><h2>More</h2><div class="path">${esc($('#ver').textContent || 'AI Recall')} · local</div></div></div>

    <h3 class="section-title">AI coding tools</h3>
    <div class="card more-row">
      <div><b>Discover CLIs</b><div class="s-sub">${tools.length} tools AI Recall knows${installed ? ` · ${installed} installed here` : ''}: which ones it reads, their websites and official install commands to copy.</div></div>
      <button class="btn" data-act="discover">Discover CLIs…</button>
    </div>

    <h3 class="section-title">Terminal</h3>
    <div class="card more-row">
      <div><b>New windows open in</b><div class="s-sub">Used by Resume in new window, Open Terminal in Folder and Continue in…. By default, the terminal you started AI Recall from.</div></div>
      <select id="term-pick">
        <option value="">Same as where AI Recall runs${state.terminalSet ? '' : ` (${esc(termLabel())})`}</option>
        ${(state.terminals ?? []).filter((t) => t.installed).map((t) => `<option value="${esc(t.id)}" ${state.terminalSet === t.id ? 'selected' : ''}>${esc(t.label)}${t.runs ? '' : ' (command goes to the clipboard)'}</option>`).join('')}
      </select>
    </div>

    <h3 class="section-title">Skills</h3>
    <div class="card more-row">
      <div><b>Skills</b><div class="s-sub">Every skill your AI tools can load: usage, context cost, updates, deprecated ones and what you could remove. Turn skills on or off per tool, or remove them. Also the toolbox button at the top (k).</div></div>
      <button class="btn" data-act="skills">Open Skills</button>
    </div>

    <h3 class="section-title">About</h3>
    <div class="card more-row">
      <div class="s-sub">AI Recall reads the session files AI coding tools keep on this computer and never changes them. It only writes when you ask: skill on/off settings, removed skills, handoff notes, Move to… and Clean up… (both backed up, with Undo). Nothing leaves your machine.</div>
      <a class="btn small" href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
    </div>

    <h3 class="section-title">Command line tips</h3>
    <div class="card table-wrap"><table><tbody>${MORE_CMDS.map(([c, d]) => `<tr><td class="mono">${esc(c)}</td><td class="muted">${esc(d)}</td></tr>`).join('')}</tbody></table></div>

    <h3 class="section-title">Keyboard shortcuts</h3>
    <div class="card more-keys">${MORE_KEYS.map(([k, d]) => `<div><kbd>${esc(k)}</kbd><span>${esc(d)}</span></div>`).join('')}</div>

    <h3 class="section-title">For AI agents</h3>
    <div class="card more-row">
      <div><div class="s-sub">Put this in CLAUDE.md or AGENTS.md so an agent can look up your past work:</div><code class="more-snippet">${esc(AGENT_SNIPPET)}</code></div>
      <button class="btn small" data-act="copy" data-text="${esc(AGENT_SNIPPET)}">Copy</button>
    </div>
  </div>`;
}

// ---------- skills: what each tool can load, usage, on/off, remove ----------
const SKILL_MODES = [['on', 'On'], ['name-only', 'Name only'], ['user-invocable-only', 'Only when typed'], ['off', 'Off']];
const SKILL_MODE_HELP = 'On: the agent sees the skill and its description. Name only: listed without the description (fewer tokens). Only when typed: hidden from the agent, /name still works. Off: hidden everywhere.';
const ORIGIN = { user: ['yours', 'A skill folder in your home directory'], project: ['project', 'A skill folder inside a project'], plugin: ['plugin', 'Part of a Claude Code plugin'], synced: ['claude.ai', 'Synced from your claude.ai account'], 'built-in': ['built-in', 'Comes with the tool'], missing: ['not found', 'Used by a session, but no longer on disk'] };

function usedSkillCount(p) {
  const n = new Set();
  for (const s of p.sessions) for (const k of Object.keys(s.skills?.used ?? {})) n.add(k);
  return n.size;
}

function showSkills(tab) {
  state.view = 'skills';
  state.selected = null;
  if (tab) state.skillFilter = tab;
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', 'false'));
  pressNav('skills-btn');
  document.querySelector('.app').classList.add('has-detail');
  history.replaceState(null, '', '#skills');
  $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row"><div><h2>Skills</h2><div class="path">what your AI tools can load · on/off changes go to your user settings (a project's own skills: that project's settings)</div></div></div>
    <div id="skills-body"><p class="muted">Loading skills…</p></div>
  </div>`;
  loadSkills(null);
}

async function loadSkills(projectId) {
  const r = await api('/api/skills' + (projectId ? '?project=' + encodeURIComponent(projectId) : '')).catch(() => null);
  if (!r) return pickerGone();
  if (!r.ok) {
    if ($('#skills-body')) $('#skills-body').innerHTML = `<p class="muted">${esc((await errText(r)) || 'Could not read skills')}</p>`;
    return;
  }
  state.skills = await r.json();
  state.skillsProject = projectId;
  renderSkills();
}

/** POST a skill change, show what happened, reload the list. */
async function skillChange(url, body, quiet) {
  const r = await api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, project: state.skillsProject || undefined }) }).catch(() => null);
  if (!r) return pickerGone();
  if (!r.ok) return toast(`Could not change it: ${(await errText(r)) || r.status}`);
  const d = await r.json().catch(() => ({}));
  toast(quiet ?? d.message ?? 'Done');
  if (!quiet) loadSkills(state.skillsProject);
}

// tabs inside Skills: [id, label, what it shows]
const SKILL_TABS = [
  ['all', 'All', 'Every skill your AI tools can load.'],
  ['usage', 'Usage', 'Skills your sessions used, most used first. "Used" counts loads by the agent and /commands you typed. "Always on" ones work without being loaded: their plugin\'s hooks run every session, or your status line runs them.'],
  ['update', 'Updatable', 'A newer version is already on this computer: Claude Code plugins are compared with the marketplace copy Claude Code last downloaded, git checkouts with their upstream as of the last fetch. AI Recall never downloads updates itself: copy the command and run it.'],
  ['deprecated', 'Deprecated', 'Old command files Claude Code loads as legacy commands, plugins dropped from their marketplace or blocklisted, and skills their author marked deprecated.'],
  ['remove', 'Can remove', 'Suggestions: never used (once there are 20+ sessions to judge by), not used for 90 days, duplicates, broken links, turned off everywhere, or no installed tool reads them. Biggest context cost first. Remove moves a folder to ~/.airecall/removed-skills/; plugins are uninstalled by Claude Code.'],
  ['off', 'Turned off', 'Turned off in at least one tool, or its plugin is disabled.'],
];
const FLAG_MARK = { update: '↑', deprecated: '!', remove: '−' };
const FLAG_TAG = { update: 'update', deprecated: 'deprecated', remove: 'can remove' };
const hasFlag = (r, k) => r.flags?.some((f) => f.kind === k);

function skillFilterPass(r, f) {
  if (f === 'usage') return r.sessions > 0 || !!r.active;
  if (f === 'update' || f === 'deprecated' || f === 'remove') return hasFlag(r, f);
  if (f === 'off') return r.tools.some((t) => t.mode !== 'on') || r.plugin?.enabled === false;
  return true;
}

/** one row per plugin: updates and deprecation are about the whole plugin */
function groupPlugins(rows, kind) {
  const out = [];
  const by = new Map();
  for (const r of rows) {
    if (!r.plugin) { out.push(r); continue; }
    const g = by.get(r.plugin.id);
    if (!g) { const x = { ...r, flags: [...r.flags], members: [r.name] }; by.set(r.plugin.id, x); out.push(x); continue; }
    g.members.push(r.name);
    g.listTokens += r.listTokens;
    for (const fl of r.flags) if (fl.kind === kind && !g.flags.some((x) => x.text === fl.text)) g.flags.push(fl);
  }
  return out;
}

function renderSkills(keepFocus) {
  const el = $('#skills-body');
  const d = state.skills;
  if (!el || !d) return;
  const f = SKILL_TABS.some(([k]) => k === state.skillFilter) ? state.skillFilter : 'all';
  const q = (state.skillQ ?? '').trim().toLowerCase();
  // the global page shows your own skills; project skills live in each project's Skills tab unless you ask
  const scopeAll = !state.skillsProject && state.skillScope === 'all';
  const all = state.skillsProject || scopeAll ? d.skills : d.skills.filter((r) => !r.projectPath);
  const matchQ = (r) => !q || (r.name + ' ' + (r.description ?? '') + ' ' + (r.display ?? '') + ' ' + (r.source ?? '') + ' ' + (r.flags ?? []).map((x) => x.text).join(' ')).toLowerCase().includes(q);
  let rows = all.filter((r) => skillFilterPass(r, f) && matchQ(r));
  if (f === 'usage') rows.sort((a, b) => b.agent + b.you - (a.agent + a.you) || b.sessions - a.sessions || !!b.active - !!a.active);
  if (f === 'remove') rows.sort((a, b) => b.listTokens - a.listTokens || a.name.localeCompare(b.name));
  if (f === 'update' || f === 'deprecated') rows = groupPlugins(rows, f);
  const flagTab = f === 'update' || f === 'deprecated' || f === 'remove';
  const used = all.filter((r) => r.sessions > 0).length;
  const alwaysOn = all.filter((r) => !r.sessions && r.active).length;
  // project skills load only in their own project: count the ones every session here gets
  const everywhere = all.filter((r) => !r.projectPath || r.projectPath === state.detail?.path && state.skillsProject);
  const idle = everywhere.filter((r) => !r.sessions && !r.active && r.listTokens > 0);
  const idleTok = idle.reduce((n, r) => n + r.listTokens, 0);
  const listTok = everywhere.reduce((n, r) => n + r.listTokens, 0);
  const removable = everywhere.filter((r) => hasFlag(r, 'remove'));
  const removeTok = removable.reduce((n, r) => n + r.listTokens, 0);
  const counts = Object.fromEntries(SKILL_TABS.map(([k]) => [k, k === 'update' || k === 'deprecated' ? groupPlugins(all.filter((r) => skillFilterPass(r, k)), k).length : all.filter((r) => skillFilterPass(r, k)).length]));
  const toolInfo = Object.fromEntries(d.tools.map((t) => [t.id, t]));
  const where = (t) => (t.writes === 'project' ? 'this project' : 'your user settings (all projects)');
  const control = (r, t) => {
    const label = TOOL_SHORT[t.tool] ?? t.tool;
    const info = toolInfo[t.tool];
    const from = t.from ? ` · set in ${t.from === 'project' ? 'project' : 'user'} settings` : '';
    if (!info?.toggle || r.origin === 'missing' || (t.tool === 'codex' && r.origin !== 'user' && r.origin !== 'project'))
      return `<span class="badge ${esc(t.tool)}" title="${esc(info?.label ?? t.tool)} reads this skill. It has no setting AI Recall can change for one skill: remove it, or manage it in ${esc(info?.label ?? t.tool)}.">${esc(label)}</span>`;
    if (t.tool === 'claude')
      return `<label class="skill-ctl" title="${esc(SKILL_MODE_HELP)} Saved in ${where(t)}${from}."><span class="badge claude">${esc(label)}</span><select data-skill-mode data-id="${esc(r.id)}" data-tool="claude">${SKILL_MODES.map(([v, l]) => `<option value="${v}" ${t.mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
    const on = t.mode === 'on';
    return `<button class="btn small skill-tog ${on ? '' : 'is-off'}" data-act="skill-mode" data-id="${esc(r.id)}" data-tool="${esc(t.tool)}" data-mode="${on ? 'off' : 'on'}" title="${esc(info.label)}: ${on ? 'on' : 'off'}${from}. Click to turn it ${on ? 'off' : 'on'} (saved in ${where(t)}).">${esc(label)} ${on ? 'on' : 'off'}</button>`;
  };
  const actions = (r) => {
    const a = [];
    for (const fl of r.flags ?? []) if (fl.cmd && fl.kind === 'update' && (f === 'update' || f === 'all')) a.push(`<button class="btn small" data-act="copy" data-text="${esc(fl.cmd)}" title="${esc(fl.cmd)}">Copy update</button>`);
    if (r.path && r.origin !== 'built-in' && r.origin !== 'missing' && !r.broken) a.push(`<button class="btn small" data-act="skill-folder" data-id="${esc(r.id)}" title="${esc(r.display ?? '')}">Folder</button>`);
    if (r.plugin) {
      a.push(`<button class="btn small" data-act="skill-plugin" data-plugin="${esc(r.plugin.id)}" data-action="${r.plugin.enabled ? 'disable' : 'enable'}" ${d.claudeOnPath ? '' : 'disabled title="claude is not on PATH"'}>${r.plugin.enabled ? 'Disable plugin' : 'Enable plugin'}</button>`);
      a.push(`<button class="btn small danger" data-act="skill-uninstall" data-plugin="${esc(r.plugin.id)}" ${d.claudeOnPath ? '' : 'disabled'}>Uninstall plugin</button>`);
    } else if (r.removable) a.push(`<button class="btn small danger" data-act="skill-remove" data-id="${esc(r.id)}">Remove</button>`);
    return a.join(' ');
  };
  // in a flag tab: why it is listed (and the command to run); elsewhere: a small tag per flag
  const flagLines = (r) => (r.flags ?? []).filter((x) => x.kind === f).map((x) => `<div class="flag f-${x.kind}"><b aria-hidden="true">${FLAG_MARK[x.kind]}</b> ${esc(x.text)}${x.cmd ? ` <code>${esc(x.cmd)}</code>` : ''}</div>`).join('');
  const flagTags = (r) => [...new Set((r.flags ?? []).map((x) => x.kind))].map((k) => ` <span class="tag t-${k}" title="${esc(r.flags.filter((x) => x.kind === k).map((x) => x.text).join(' · '))}">${FLAG_TAG[k]}</span>`).join('');
  const tabInfo = SKILL_TABS.find(([k]) => k === f);
  const since = d.since ? new Date(d.since).toLocaleDateString() : '';
  const empty = { update: 'Nothing to update: every plugin matches its marketplace copy, and no skill checkout is behind its upstream.', deprecated: 'Nothing deprecated.', remove: 'Nothing to suggest removing.', usage: 'No session used a skill yet.', off: 'Nothing is turned off.' }[f] ?? 'No skills match.';
  const third = f === 'remove' || f === 'update' || f === 'deprecated'
    ? stat('Can remove', removable.length, removable.length ? `~${compact(removeTok)} tokens per Claude session` : 'nothing to suggest')
    : d.thin
      ? stat('No use found', idle.length, `in the ${d.sessions} session${d.sessions === 1 ? '' : 's'} still on disk`)
      : stat('Never used', idle.length, idle.length ? `~${compact(idleTok)} tokens per session` : 'nothing idle');
  const typedSince = d.typedSince ? new Date(d.typedSince).toLocaleDateString() : '';
  // a short history makes "never used" meaningless: say so, and how to keep more
  const thinNote = d.thin && (f === 'all' || f === 'usage' || f === 'remove') ? `<div class="card thin-note">
      <b>Only ${fmt(d.sessions ?? 0)} session${d.sessions === 1 ? ' is' : 's are'} still on disk</b>, too few to tell which skills you don't use, so "Can remove" skips never-used skills for now.
      Claude Code deletes transcripts after 30 days. To keep a year, add <code>"cleanupPeriodDays": 365</code> <button class="btn small" data-act="copy" data-text="&quot;cleanupPeriodDays&quot;: 365">Copy</button> to <code>~/.claude/settings.json</code>.
      AI Recall keeps the counts of sessions it has read${typedSince ? `, and counts /commands you typed from Claude Code's prompt history (back to ${esc(typedSince)})` : ''}, so this fills in over time.
    </div>` : '';
  el.innerHTML = `
    <div class="stats">
      ${stat('Skills', all.length, `${used} used in ${state.skillsProject ? 'this project' : 'your sessions'}${alwaysOn ? ` · ${alwaysOn} always on` : ''}`)}
      ${stat('Skill list', '~' + compact(listTok), `tokens in every Claude session${state.skillsProject ? ' here' : ''}`)}
      ${third}
    </div>
    ${thinNote}
    <nav class="seg skill-tabs" role="tablist" aria-label="Skills">${SKILL_TABS.map(([k, l, help]) => `<button role="tab" data-act="skill-filter" data-f="${k}" aria-pressed="${f === k}" aria-selected="${f === k}" title="${esc(help)}">${l} <span class="n">${counts[k]}</span></button>`).join('')}</nav>
    <div class="skills-bar">
      <p class="muted small skill-help">${esc(tabInfo[2])}</p>
      ${state.skillsProject ? '' : `<div class="seg" role="group" aria-label="Which skills"><button data-act="skill-scope" data-s="global" aria-pressed="${!scopeAll}" title="Your own skills, plugins, claude.ai and built-in skills: what every session can load">Global</button><button data-act="skill-scope" data-s="all" aria-pressed="${scopeAll}" title="Also the skills inside each project">+ project skills</button></div>`}
      <input id="skill-q" type="search" placeholder="Filter skills" value="${esc(state.skillQ ?? '')}" autocomplete="off" spellcheck="false">
    </div>
    <div class="card table-wrap">
      <table class="wide skills">
        <thead><tr><th>Skill</th><th>Tools</th><th class="num" title="Times used (by the agent or typed by you), in how many sessions, and when last. Always on: it works without being loaded as a skill (plugin hooks, your status line)">Used</th><th class="num" title="Claude Code sessions that listed it for the agent">Offered</th><th class="num" title="Rough tokens its line adds to every Claude Code session">~Tokens</th><th></th></tr></thead>
        <tbody>${rows.slice(0, 400).map((r) => `<tr>
          <td>
            <div class="s-title">${esc(r.members?.length > 1 ? r.plugin.id : r.name)} <span class="tag" title="${esc(ORIGIN[r.origin]?.[1] ?? '')}">${esc(ORIGIN[r.origin]?.[0] ?? r.origin)}</span>${r.kind === 'command' ? ' <span class="tag">command</span>' : ''}${r.plugin && !(r.members?.length > 1) ? ` <span class="tag" title="Claude Code plugin">${esc(r.plugin.id)}${r.plugin.enabled ? '' : ' · disabled'}</span>` : ''}${r.version ? ` <span class="tag" title="Installed version">${esc(r.version)}</span>` : ''}${r.projectName && !state.skillsProject ? ` <span class="tag">${esc(r.projectName)}</span>` : ''}${flagTab ? '' : flagTags(r)}</div>
            ${flagTab ? flagLines(r) : ''}
            ${r.members?.length > 1 ? `<div class="s-sub">${r.members.length} skills: ${esc(trunc(r.members.join(', '), 220))}</div>` : r.description ? `<div class="s-sub">${esc(trunc(r.description, 180))}</div>` : ''}
            ${r.display || r.source ? `<div class="s-sub mono">${esc(r.display ?? '')}${r.source && !(r.display ?? '').includes(r.source.replace(/^git /, '')) ? `${r.display ? ' · ' : ''}${esc(r.source)}` : ''}</div>` : ''}
          </td>
          <td><div class="skill-tools">${r.members?.length > 1 ? r.tools.map((t) => `<span class="badge ${esc(t.tool)}">${esc(TOOL_SHORT[t.tool] ?? t.tool)}</span>`).join('') : r.tools.map((t) => control(r, t)).join('') || '<span class="faint">—</span>'}</div></td>
          <td class="num" title="${r.agent} by the agent · ${r.you} typed by you${r.lastUsed ? ' · last ' + new Date(r.lastUsed).toLocaleString() : ''}">${r.agent + r.you || (r.active ? '' : '—')}${r.sessions ? `<div class="s-sub">${r.sessions} session${r.sessions === 1 ? '' : 's'}</div>` : ''}${r.lastUsed ? `<div class="s-sub">${rel(r.lastUsed)}</div>` : ''}${r.active ? `<div><span class="tag t-on" title="${esc(r.active)}">always on</span></div>` : ''}</td>
          <td class="num">${r.offeredIn || '—'}</td>
          <td class="num">${r.listTokens || '—'}</td>
          <td class="skill-acts">${actions(r)}</td>
        </tr>`).join('') || `<tr><td colspan="6" class="muted">${q ? 'No skills match.' : esc(empty)}</td></tr>`}</tbody>
      </table>
    </div>
    ${rows.length > 400 ? `<p class="note">Showing 400 of ${rows.length}: filter to see the rest.</p>` : ''}
    <p class="note">Usage covers the ${fmt(d.sessions ?? 0)} session${d.sessions === 1 ? '' : 's'} AI Recall can read${since ? ` (since ${esc(since)})` : ''}: Claude Code records every skill it loads; for Codex, Copilot CLI and Gemini a skill counts when the agent read its SKILL.md.${typedSince ? ` Skills you typed as /commands also count from Claude Code's prompt history (since ${esc(typedSince)}).` : ''} "Never used" means not used in those sessions. On/off changes apply to new sessions. Remove moves the folder to <code>~/.airecall/removed-skills/</code>, so you can put it back.</p>`;
  if (keepFocus) { const i = $('#skill-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}

function confirmSkillRemove(id) {
  const r = state.skills?.skills.find((x) => x.id === id);
  if (!r) return;
  const readers = r.tools.map((t) => TOOL_LABEL[t.tool] ?? t.tool);
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Remove ${esc(r.name)}?</h2><button class="btn small" data-act="close-modal">Cancel</button></header>
    <p>This moves <code>${esc(r.display ?? '')}</code> to <code>~/.airecall/removed-skills/</code>. Nothing is deleted: move it back to restore it.</p>
    ${readers.length > 1 ? `<p class="muted small">This folder is shared: ${esc(readers.join(', '))} will all stop seeing it.</p>` : ''}
    ${r.origin === 'project' ? '<p class="muted small">It is inside a project, so git will show it as deleted.</p>' : ''}
    <div class="modal-actions"><button class="btn danger" data-act="skill-remove-go" data-id="${esc(id)}">Remove</button><button class="btn" data-act="close-modal">Cancel</button></div>`);
}

function confirmPluginUninstall(pluginId) {
  const rows = state.skills?.skills.filter((x) => x.plugin?.id === pluginId) ?? [];
  if (!rows.length) return;
  const sc = rows[0].plugin.scope;
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Uninstall plugin ${esc(pluginId)}?</h2><button class="btn small" data-act="close-modal">Cancel</button></header>
    <p>This runs <code>claude plugin uninstall ${esc(pluginId)} --scope ${esc(sc)}</code>. Claude Code removes the plugin and its ${rows.length} skill${rows.length === 1 ? '' : 's'} and commands:</p>
    <p class="muted small">${esc(rows.map((r) => r.name).join(', '))}</p>
    <p class="muted small">To get it back, install it again with <code>claude plugin install</code>.</p>
    <div class="modal-actions"><button class="btn danger" data-act="skill-uninstall-go" data-plugin="${esc(pluginId)}">Uninstall</button><button class="btn" data-act="close-modal">Cancel</button></div>`);
}

// ---------- memory: what every session knows, which notes are used, whether they seem to help ----------
const MEM_TABS = [['report', 'Report'], ['notes', 'Notes'], ['global', 'Top-level']];
const VERDICT = {
  holding: ['has not come up again', 'You brought this up before the note was saved, and not since'],
  less: ['comes up less often', 'Your prompts bring it up at most half as often as before'],
  repeated: ['may still come up', 'Prompts after saving still bring it up: check the examples, the note may be ignored or unclear'],
  silent: ['no evidence', 'Never came up in a prompt, before or after saving, so there is nothing to judge by'],
  early: ['too early', 'Fewer than 20 prompts in this project since it was saved'],
};
const count = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

async function fetchMemory() {
  const r = await api('/api/memory').catch(() => null);
  return r?.ok ? await r.json() : null;
}

/** The "Global" box at the top of the project list. */
async function loadGlobal() {
  const d = await fetchMemory();
  if (!d) return;
  state.memory = d;
  const g = d.global;
  const rows = [
    ['report', 'Memory report', d.effect.verdict.title.toLowerCase()],
    ['notes', 'Memory notes', `${d.totals.notes} in ${count(d.totals.projects, 'project')}`],
    ['global', 'Top-level memory', g.files.length ? count(g.files.length, 'file') : 'none'],
    ['skills', 'Skills', `${d.skills.total} · ${d.skills.used} used`],
    ['setup', 'MCP · agents · hooks · plugins', `${g.mcp.length} · ${g.agents.length} · ${g.hooks.length} · ${g.plugins.length}`],
  ];
  $('#global-list').innerHTML = rows.map(([go, l, v]) => `<li><button data-go="${go}">${esc(l)}<span class="v">${esc(v)}</span></button></li>`).join('');
  const box = $('#global-box');
  if (box.hidden) {
    let open = true;
    try { open = localStorage.getItem('globalBox') !== '0'; } catch {}
    box.open = open;
    box.hidden = false;
  }
  if (state.view === 'memory') renderMemory();
}

async function showMemory(tab) {
  state.view = 'memory';
  state.selected = null;
  state.memTab = tab === 'setup' || MEM_TABS.some(([k]) => k === tab) ? tab : 'report';
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', 'false'));
  pressNav('memory');
  document.querySelector('.app').classList.add('has-detail');
  history.replaceState(null, '', state.memTab === 'setup' ? '#setup' : '#memory/' + state.memTab);
  if (!state.memory) {
    $('#detail').innerHTML = '<div class="wrap"><p class="muted">Reading memory…</p></div>';
    state.memory = await fetchMemory();
    if (state.view !== 'memory') return;
    if (!state.memory) { $('#detail').innerHTML = '<div class="wrap"><p class="muted">Could not read the memory report.</p></div>'; return; }
  }
  renderMemory();
  $('#detail').scrollTop = 0; // a new page starts at its top
}

function renderMemory() {
  const d = state.memory;
  const tab = state.memTab;
  document.querySelectorAll('#global-list button').forEach((b) => {
    if (b.dataset.go === tab) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  });
  if (tab === 'setup') {
    $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row"><div><h2>Setup</h2><div class="path">MCP servers, agents, hooks and plugins your AI tools load in every project</div></div></div>
    ${setupPage(d.global)}
  </div>`;
    return;
  }
  const body = tab === 'notes' ? memNotes(d) : tab === 'global' ? memGlobal(d) : memReport(d);
  $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row">
      <div><h2>Memory</h2><div class="path">what your AI tools remember, and whether it is used · read from local files, nothing leaves your machine</div></div>
      <div class="actions"><button class="btn" data-act="mem-ask" title="Opens the Ask box with a question filled in. The tool you pick reads your history, which goes to its model.">Ask an agent to judge…</button></div>
    </div>
    <nav class="seg skill-tabs" role="tablist" aria-label="Memory">${MEM_TABS.map(([k, l]) => `<button role="tab" data-act="mem-tab" data-t="${k}" aria-pressed="${tab === k}" aria-selected="${tab === k}">${l}</button>`).join('')}</nav>
    ${body}
  </div>`;
}

const ofCount = (n, d) => (d ? `<div class="s-sub">${n} of ${fmt(d)}</div>` : '');
const memVal = (v, unit) => (v == null ? '—' : unit === '%' ? pct(v) : compact(Math.round(v)));

function memReport(d) {
  const t = d.totals, e = d.effect, s = d.skills;
  const judged = d.notes.filter((n) => n.again);
  const by = countBy(judged, (n) => n.again.verdict);
  const flagged = judged.filter((n) => n.again.verdict === 'repeated');
  const unindexed = d.notes.filter((n) => !n.indexed);
  return `
    <div class="stats">
      ${stat('Notes', t.notes, `in ${count(t.projects, 'project')}`)}
      ${stat('Reached sessions', `${t.sessionsWithMemory} of ${t.sessions}`, 'had a memory index in context')}
      ${stat('Notes opened', t.opened, 'at least once, in sessions on disk')}
      ${stat('Skills used', `${s.used} of ${s.total}`, `list costs ~${compact(s.listTokens)} tokens per session`)}
    </div>

    <h3 class="section-title">Effect on output</h3>
<div class="card verdict"><b>${esc(e.verdict.title)}.</b> ${esc(e.verdict.text)}</div>
    <div class="card table-wrap"><table>
      <thead><tr><th></th><th class="num">With memory</th><th class="num">Without</th></tr></thead>
      <tbody><tr><td>Requests compared</td><td class="num">${e.with.requests}</td><td class="num">${e.without.requests}</td></tr>
      ${e.rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${memVal(r.with, r.unit)}${ofCount(r.withN, r.withOf)}</td><td class="num">${memVal(r.without, r.unit)}${ofCount(r.withoutN, r.withoutOf)}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="note">Claude Code only, and only projects that have both kinds of request. This shows a difference, not its cause: "without" is mostly the start of a project, before its first note, when the work is different too. "Corrected" counts prompts that open like a correction ("no, …", "still broken", "I told you …"), in English.</p>
    ${e.projects.length ? `<h3 class="section-title">By project</h3><div class="card table-wrap"><table>
      <thead><tr><th>Project</th><th class="num">Requests with / without</th><th class="num">Corrected</th><th class="num">Tool failures</th><th class="num">Output / request</th></tr></thead>
      <tbody>${e.projects.map((p) => {
        const pair = (r) => `${memVal(r.with, r.unit)} / ${memVal(r.without, r.unit)}`;
        return `<tr data-id="${esc(p.id)}" style="cursor:pointer"><td>${esc(p.name)}${p.thin ? ' <span class="tag" title="Under 30 requests on one side">little data</span>' : ''}</td><td class="num">${p.with.requests} / ${p.without.requests}</td><td class="num">${pair(p.rows[0])}</td><td class="num">${pair(p.rows[3])}</td><td class="num">${pair(p.rows[4])}</td></tr>`;
      }).join('')}</tbody></table></div>` : ''}

    <h3 class="section-title">Did you have to say it again?</h3>
    ${judged.length ? `<p class="small muted">${count(judged.length, 'feedback or user note')}: ${Object.keys(VERDICT).filter((k) => by[k]).map((k) => `<span title="${esc(VERDICT[k][1])}">${by[k]} ${esc(VERDICT[k][0])}</span>`).join(' · ')}. Matched on shared words, so read the prompts before you trust it.</p>` : '<p class="muted">No feedback or user notes to judge yet.</p>'}
    ${flagged.length ? noteTable(flagged) : ''}

    ${unindexed.length ? `<h3 class="section-title">Notes the agent is not told about · ${unindexed.length}</h3><p class="small muted">MEMORY.md has no link to them, and only MEMORY.md is loaded.</p>${noteTable(unindexed)}` : ''}
    ${d.problems.length ? `<h3 class="section-title">Index problems</h3><ul class="small">${d.problems.map((p) => `<li><b>${esc(p.project)}</b>: ${esc(p.text)}</li>`).join('')}</ul>` : ''}

    <h3 class="section-title">Most used skills</h3>
    <div class="card table-wrap"><table><thead><tr><th>Skill</th><th class="num">Used</th><th class="num">Sessions</th><th class="num">Last</th></tr></thead>
      <tbody>${s.top.map((k) => `<tr><td class="mono">${esc(k.name)}</td><td class="num">${k.uses}</td><td class="num">${k.sessions}</td><td class="num">${k.lastUsed ? rel(k.lastUsed) : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No session used a skill yet.</td></tr>'}</tbody></table></div>
    <p><button class="btn small" data-act="skills">All skills…</button> <span class="small muted">${s.thin ? 'Too few sessions to say which are never used.' : `${s.idle} listed in every session and never used.`}</span></p>`;
}

function noteTable(notes) {
  return `<div class="card table-wrap"><table class="wide">
    <thead><tr><th>Note</th><th class="num" title="Sessions that had this note's line in context since it was saved">Reached</th><th class="num" title="Times an agent opened the note itself">Opened</th><th class="num">~Tokens</th><th>Since it was saved</th></tr></thead>
    <tbody>${notes.map((n) => `<tr>
      <td><div class="s-title"><span class="mono">${esc(n.name)}</span> <span class="tag">${esc(n.type ?? 'other')}</span>${n.indexed ? '' : ' <span class="tag t-remove" title="MEMORY.md has no link to it">not in index</span>'}</div>${n.description ? `<div class="s-sub">${esc(trunc(n.description, 180))}</div>` : ''}<div class="s-sub"><button class="btn small" data-act="mem-project" data-p="${esc(n.projectId)}">${esc(n.project)}</button> saved ${rel(n.saved)}</div></td>
      <td class="num">${n.reached || '—'}</td>
      <td class="num">${n.opened || '—'}${n.lastOpened ? `<div class="s-sub">${rel(n.lastOpened)}</div>` : ''}</td>
      <td class="num">${n.tokens}</td>
      <td>${n.again ? `<span title="${esc(VERDICT[n.again.verdict][1])}">${esc(VERDICT[n.again.verdict][0])}</span><div class="s-sub">${n.again.before} of ${n.again.beforeOf} prompts before · ${n.again.after} of ${n.again.afterOf} after</div>${n.again.examples.length ? `<ul class="again">${n.again.examples.map((x) => `<li>${rel(x.ts)}: ${esc(x.text)}</li>`).join('')}</ul>` : ''}` : '<span class="faint">—</span>'}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

function memNotes(d) {
  if (!d.notes.length) return empty('No memory notes yet.', 'Claude Code saves them in ~/.claude/projects/<encoded-path>/memory/.');
  return `<p class="note">Most opened first. "Reached" and "Opened" cover the Claude Code sessions still on disk; Claude Code deletes transcripts after 30 days, so an old note can show no use.</p>${noteTable(d.notes)}`;
}

const toolBadge = (t) => `<span class="badge ${esc(t)}">${esc(TOOL_SHORT[t] ?? t)}</span>`;

function memGlobal(d) {
  const files = d.global.files;
  if (!files.length) return empty('No top-level memory.', 'Tools load these in every project: ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md, …');
  return `<p class="note">Instruction files load in every project. A Claude Code agent's own memory (~/.claude/agent-memory) loads when that agent runs.</p>
    <div class="mem-grid">${files.map((f) => `<details class="card mem"><summary>${toolBadge(f.tool)}<span class="mname">${esc(f.name)}</span><span class="mtime">${rel(f.mtime)}</span><span class="mdesc">${esc(f.shown)} · ~${compact(Math.round(f.size / 4))} tokens</span></summary><div class="md">${f.link ? '<p class="muted">This is a link, so AI Recall does not open it.</p>' : md(f.content ?? '')}</div></details>`).join('')}</div>`;
}

function setupPage(g) {
  const table = (title, head, rows, none) => `<h3 class="section-title">${title} · ${rows.length}</h3>${rows.length ? `<div class="card table-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : `<p class="muted small">${none}</p>`}`;
  return `
    ${table('MCP servers', ['Server', 'Tool', 'Calls'], g.mcp.map((m) => `<tr><td class="mono">${esc(m.name)}</td><td>${toolBadge(m.tool)}</td><td>${m.calls ? `${m.calls} in ${count(m.sessions, 'session')}` : '<span class="faint">none seen</span>'}</td></tr>`), 'None set up for all projects.')}
    ${table('Agents', ['Agent', 'Tool', 'Description'], g.agents.map((a) => `<tr><td class="mono">${esc(a.name)}</td><td>${toolBadge(a.tool)}</td><td class="muted">${esc(a.description ?? '')}</td></tr>`), 'No agents in your home folder.')}
    ${table('Claude Code hooks', ['Event', 'Command'], g.hooks.map((h) => `<tr><td>${esc(h.event)}</td><td class="mono">${esc(h.command)}</td></tr>`), 'None in ~/.claude/settings.json.')}
    ${table('Claude Code plugins', ['Plugin', 'Status'], g.plugins.map((p) => `<tr><td class="mono">${esc(p.id)}</td><td>${p.enabled ? 'on' : 'off'}</td></tr>`), 'None.')}`;
}

// ---------- agent health (Sentry-style, local) ----------
const pct = (x) => (x * 100 >= 10 ? (x * 100).toFixed(0) : (x * 100).toFixed(1)) + '%';
async function showHealth(days = state.healthDays ?? 30) {
  state.view = 'health';
  state.healthDays = days;
  state.selected = null;
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', 'false'));
  pressNav('health-btn');
  document.querySelector('.app').classList.add('has-detail');
  history.replaceState(null, '', '#health/' + days);
  const h = await (await api('/api/health' + (days ? '?days=' + days : ''))).json();
  if (state.view !== 'health') return;
  const t = h.totals;
  const tools = h.tools.filter((x) => !x.server).sort((a, b) => b.calls - a.calls);
  const cmp = (rows) => `<div class="card table-wrap"><table>
    <thead><tr><th></th><th class="num">Sessions</th><th class="num">Requests</th><th class="num">$ / request</th><th class="num">Output / request</th><th class="num">Tool failures</th><th class="num">Median request</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td class="mono">${esc(r.key)}</td><td class="num">${r.sessions}</td><td class="num">${r.requests}</td><td class="num">${r.costPerRequest != null ? usd(r.costPerRequest) : '—'}</td><td class="num">${r.outputPerRequest != null ? compact(r.outputPerRequest) : '—'}</td><td class="num">${r.toolErrorRate != null ? pct(r.toolErrorRate) : '—'}</td><td class="num">${ms2(r.medianRequestMs) || '—'}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No data.</td></tr>'}</tbody></table></div>`;
  $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row">
      <div><h2>Agent health</h2><div class="path">${days ? `last ${days} days` : 'all time'} · from the agents' own transcripts (Claude Code has the most detail) · nothing leaves your machine</div></div>
      <div class="actions seg" role="group" aria-label="Time window">${[[7, '7d'], [30, '30d'], [90, '90d'], [0, 'All']].map(([d, l]) => `<button data-hdays="${d}" aria-pressed="${days === d}">${l}</button>`).join('')}</div>
    </div>
    ${h.alerts.length ? `<div class="alerts">${h.alerts.map((a) => `<div class="alert ${a.level}">${a.level === 'over' ? '✖' : '⚠'} ${esc(a.text)}</div>`).join('')}</div>` : ''}
    <div class="stats">
      ${stat('Tool calls', compact(t.toolCalls), `${t.sessions} sessions`)}
      ${stat('Failed', t.toolErrors, t.toolCalls ? pct(t.toolErrors / t.toolCalls) + ' of tool calls' : '')}
      ${stat('Denied', t.denied, 'by you or a rule')}
      ${stat('API errors', t.apiErrors, `${t.interrupts} interruptions`)}
    </div>
    <h3 class="section-title">Issues <span class="muted small">· failures grouped across sessions</span></h3>
    <div class="card table-wrap"><table class="wide">
      <thead><tr><th class="num">Count</th><th>Issue</th><th>Where</th><th>Last seen</th></tr></thead>
      <tbody>${h.issues.slice(0, 60).map((g) => `<tr>
        <td class="num"><b>${g.count}</b></td>
        <td><div class="s-title"><span class="badge" style="--c:${g.kind === 'tool' || g.kind === 'api' ? 'var(--bad, #d9534f)' : 'var(--faint)'}">${esc(g.tool ?? g.kind)}</span> ${esc(trunc(g.title, 140))}</div>${g.detail ? `<div class="s-sub mono">${esc(trunc(g.detail, 140))}</div>` : ''}</td>
        <td class="small">${esc(g.projects.slice(0, 3).join(', '))}${g.projects.length > 3 ? ` +${g.projects.length - 3}` : ''}<div class="s-sub">${g.sessions} session${g.sessions === 1 ? '' : 's'} · ${esc(g.agents.join(', '))}</div></td>
        <td style="white-space:nowrap">${g.lastSeen ? rel(g.lastSeen) : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No failures in this window.</td></tr>'}</tbody>
    </table></div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px">
      <div>
        <h3 class="section-title">Tools</h3>
        <div class="card table-wrap"><table>
          <thead><tr><th>Tool</th><th class="num">Calls</th><th class="num">Failed</th><th class="num">Rate</th><th class="num">Avg time</th></tr></thead>
          <tbody>${tools.slice(0, 25).map((x) => `<tr><td class="mono">${esc(x.name)}</td><td class="num">${fmt(x.calls)}</td><td class="num ${x.errors ? 'bad-text' : ''}">${x.errors}</td><td class="num">${pct(x.errorRate)}</td><td class="num" title="call to result, including any wait for your approval">${ms2(x.avgMs) || '—'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No tool calls.</td></tr>'}</tbody>
        </table></div>
      </div>
      <div>
        <h3 class="section-title">MCP servers</h3>
        <div class="card table-wrap"><table>
          <thead><tr><th>Server</th><th class="num">Calls</th><th class="num">Failed</th><th class="num">Rate</th><th>Used in</th></tr></thead>
          <tbody>${h.mcp.map((m) => `<tr><td class="mono" title="${esc(m.tools.join(', '))}">${esc(m.server)}<div class="s-sub">${m.tools.length} tool${m.tools.length === 1 ? '' : 's'}</div></td><td class="num">${fmt(m.calls)}</td><td class="num ${m.errors ? 'bad-text' : ''}">${m.errors}</td><td class="num">${m.calls ? pct(m.errorRate) : '—'}</td><td class="small">${m.calls ? esc(m.projects.slice(0, 3).join(', ')) : `<span class="muted">configured in ${m.configuredIn}, never called</span>`}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No MCP servers seen.</td></tr>'}</tbody>
        </table></div>
      </div>
    </div>
    <h3 class="section-title">Models <span class="muted small">· per request, whole sessions</span></h3>
    ${cmp(h.models)}
    <h3 class="section-title">Agent versions <span class="muted small">· did an upgrade change cost or failures?</span></h3>
    ${cmp(h.versions)}
    <p class="note">Budgets and alerts: set <code>AIRECALL_BUDGET="day=20,week=100,month=300"</code> before starting airecall; <code>airecall check</code> prints the same alerts for cron or a status line. Export for Sentry, Grafana or Langfuse: <code>airecall export --format otel &gt; traces.json</code>.</p>
  </div>`;
}

function promptsPane(p) {
  if (!p.prompts.length) return empty('No prompt history.');
  return `<p class="muted small">Latest ${p.prompts.length} of ${fmt(p.promptCount)} prompts. Secrets that look like tokens are redacted.</p>
    <ul class="timeline card" style="padding:4px 16px">${p.prompts.map(promptLi).join('')}</ul>`;
}

function filesPane(p) {
  if (!p.exists) return empty('Folder no longer exists.');
  if (!p.instructions.length) return empty('No agent instruction files in this folder.', 'Looked for CLAUDE.md, AGENTS.md, .claude/, .github/copilot-instructions.md, .mcp.json, .cursor/rules, GEMINI.md…');
  return `<div class="files">${p.instructions
    .map((f) => `<button class="card file" data-act="view" data-path="${esc(f.path)}" ${f.name.endsWith(')') ? 'disabled' : ''}><div class="fname">${esc(f.name)}</div><div class="fmeta">${f.name.endsWith(')') ? 'folder' : bytes(f.size)} · ${rel(f.mtime)}</div></button>`)
    .join('')}</div><div id="viewer"></div>`;
}

function plansPane(p) {
  return `
    ${p.todos.length ? `<h3 class="section-title">Todos</h3><div class="card" style="padding:4px 16px">${p.todos
      .map((t) => `<div class="todo"><span class="st st-${esc(t.status)}">${{ done: '✓', in_progress: '▶', blocked: '■' }[t.status] ?? '○'}</span><div><div>${esc(t.title)}</div>${t.description ? `<div class="s-sub">${esc(t.description)}</div>` : ''}</div></div>`)
      .join('')}</div>` : ''}
    ${p.plans.map((pl) => `<h3 class="section-title">Plan · ${TOOL_LABEL[pl.tool]} · ${rel(pl.mtime)}</h3><div class="card md">${md(pl.content)}</div>`).join('')}`;
}

function promptLi(x) {
  const cmd = /^[/!]/.test(x.text);
  return `<li><span class="ts" title="${new Date(x.ts).toLocaleString()}">${rel(x.ts)}</span><span class="tx ${cmd ? 'cmd' : ''}">${esc(trunc(x.text, 600))}</span></li>`;
}

function resumeCmd(p, s) {
  return s.resume || ''; // built + validated server-side (src/resume.ts)
}

// ---------- stats view ----------
const tok = (u) => u.input + u.output + u.cacheRead + u.cacheWrite;
const usd = (n) => (n >= 100 ? '$' + n.toFixed(0) : n >= 1 ? '$' + n.toFixed(2) : n > 0 ? '$' + n.toFixed(3) : '$0');
/** Cost cell: "n/a" when the only usage ran on models with no known price (not a real $0). */
const costCell = (b) => (b.cost > 0 || !b.unpricedTokens ? usd(b.cost) : '<span class="muted" title="No price known for these models">n/a</span>');

async function showStats(days = state.statsDays) {
  state.view = 'stats';
  state.statsDays = days;
  state.selected = null;
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', 'false'));
  pressNav('stats-btn');
  document.querySelector('.app').classList.add('has-detail');
  history.replaceState(null, '', '#stats' + (days ? '/' + days : ''));
  const st = await (await api('/api/stats' + (days ? '?days=' + days : ''))).json();
  if (state.view !== 'stats') return;
  const t = st.totals;
  const tools = Object.entries(st.byTool).sort((a, b) => b[1].cost - a[1].cost || tok(b[1].tokens) - tok(a[1].tokens));
  const models = Object.entries(st.byModel).filter(([, b]) => tok(b.tokens)).sort((a, b) => b[1].cost - a[1].cost || tok(b[1].tokens) - tok(a[1].tokens));
  const maxModel = Math.max(...models.map(([, b]) => b.cost), 0.0001);
  const maxProj = Math.max(...st.byProject.map((p) => p.cost), 0.0001);
  const maxDay = Math.max(...st.daily.map((d) => d.cost), 0.0001);
  const ca = st.claudeAllTime;
  const staleDays = ca?.asOf ? Math.round((Date.now() - Date.parse(ca.asOf)) / 864e5) : 0;

  $('#detail').innerHTML = `
  <div class="wrap">
    <button class="btn back" data-act="back">← Projects</button>
    <div class="title-row">
      <div><h2>Usage &amp; cost</h2><div class="path">${days ? 'last ' + days + ' days' : 'all time'} · cost = recorded by the agent, else estimated at Anthropic API list prices (${esc(st.pricingAsOf)})</div></div>
      <div class="actions seg" role="group" aria-label="Time window">
        ${[[7, '7d'], [30, '30d'], [90, '90d'], [0, 'All']].map(([d, l]) => `<button data-days="${d}" aria-pressed="${(days || 0) === d}">${l}</button>`).join('')}
      </div>
    </div>
    <div class="stats">
      ${stat('Cost', '≈ ' + usd(t.cost), `recorded ${usd(t.recordedCost)} · est. ${usd(t.estimatedOnlyCost)}`)}
      ${stat('Tokens', compact(tok(t.tokens)), `${compact(t.tokens.output)} out · ${compact(t.tokens.cacheRead)} cache read`)}
      ${stat('Sessions', t.sessions, `${st.byProject.length} projects`)}
      ${t.premiumRequests ? stat('Copilot', t.premiumRequests, 'premium requests') : ''}
    </div>
    <p class="note">Subscriptions (Claude Pro/Max, Copilot) don't bill per token — this is what the same usage would cost on the API.${t.unpricedTokens ? ` ${compact(t.unpricedTokens)} tokens ran on models with no known price and are not in the cost.` : ''}</p>

    <h3 class="section-title">Daily cost (estimated)</h3>
    <div class="card">
      <div class="chart">${st.daily.map((d) => `<div class="col ${d.cost ? '' : 'zero'}" title="${esc(d.day)}: ${usd(d.cost)} · ${compact(d.tokens)} tokens"><span style="height:${(d.cost / maxDay) * 100}%"></span></div>`).join('')}</div>
      <div class="chart-axis"><span>${esc(st.daily[0]?.day ?? '')}</span><span>peak ${usd(maxDay === 0.0001 ? 0 : maxDay)}</span><span>${esc(st.daily.at(-1)?.day ?? '')}</span></div>
    </div>

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px">
      <div>
        <h3 class="section-title">By tool</h3>
        <div class="card table-wrap"><table>
          <thead><tr><th>Tool</th><th class="num">Tokens</th><th class="num">Cost</th><th class="num">Sessions</th></tr></thead>
          <tbody>${tools.map(([k, b]) => `<tr><td><span class="badge ${esc(k)}">${esc(TOOL_LABEL[k] ?? k)}</span></td><td class="num">${compact(tok(b.tokens))}</td><td class="num">${costCell(b)}</td><td class="num">${b.sessions}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
      <div>
        <h3 class="section-title">By model</h3>
        <div class="card table-wrap"><table>
          <thead><tr><th>Model</th><th></th><th class="num">Tokens</th><th class="num">Cost</th></tr></thead>
          <tbody>${models.map(([m, b]) => `<tr><td class="mono">${esc(m)}</td><td class="hbar-wrap"><div class="hbar" style="width:${(b.cost / maxModel) * 100}%"></div></td><td class="num">${compact(tok(b.tokens))}</td><td class="num">${b.priced ? usd(b.cost) : 'n/a'}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
    </div>

    <h3 class="section-title">By project</h3>
    <div class="card table-wrap"><table>
      <thead><tr><th>Project</th><th></th><th class="num">Cost</th><th class="num">Tokens</th><th class="num">Sessions</th><th>Last active</th></tr></thead>
      <tbody>${st.byProject.map((p) => `<tr class="clickable" data-id="${esc(p.id)}" style="cursor:pointer"><td><div class="s-title">${esc(p.name)}</div><div class="s-sub mono">${esc(p.path)}</div></td><td class="hbar-wrap"><div class="hbar" style="width:${(p.cost / maxProj) * 100}%"></div></td><td class="num">${costCell(p)}</td><td class="num">${compact(p.tokens)}</td><td class="num">${p.sessions}</td><td>${rel(p.lastActive)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No usage in this window.</td></tr>'}</tbody>
    </table></div>

    ${ca && !days ? `
    <h3 class="section-title">Claude Code all-time (its own counters, as of ${esc(ca.asOf ?? '?')})</h3>
    <div class="card" style="padding:12px 16px">
      <div class="stats" style="margin:0 0 10px">
        ${stat('≈ Cost', usd(ca.costUSD || ca.estCostUSD), ca.costUSD ? 'recorded' : 'API-price equivalent')}
        ${stat('Sessions', ca.totalSessions ?? '?', 'since ' + esc(ca.firstSessionDate?.slice(0, 10) ?? '?'))}
        ${stat('Messages', compact(ca.totalMessages ?? 0), ca.busiestHours.length ? 'busiest ' + ca.busiestHours.map((x) => String(x.hour).padStart(2, '0') + ':00').join(', ') : '')}
      </div>
      <table><tbody>${ca.models.map((m) => `<tr><td class="mono">${esc(m.model)}</td><td class="num">${compact(m.tokens)}</td><td class="num">${m.costUSD ? usd(m.costUSD) : m.estCostUSD != null ? '≈ ' + usd(m.estCostUSD) : 'n/a'}</td></tr>`).join('')}</tbody></table>
      ${!ca.costUSD && ca.estCostUSD ? '<p class="note">Lower bound: this file doesn\'t say which cache writes used the 1-hour TTL (2× input price), so all are priced at the 5-minute rate (1.25×).</p>' : ''}
      ${staleDays > 7 ? `<p class="note">Claude Code stopped updating this file ${staleDays} days ago; newer usage appears only in the sections above.</p>` : ''}
    </div>` : ''}
  </div>`;
}

// ---------- tiny markdown ----------
function md(src) {
  const lines = String(src ?? '').split('\n');
  let out = '', inCode = false, list = null;
  const closeList = () => { if (list) { out += `</${list}>`; list = null; } };
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|\W)\*([^*\s][^*]*)\*(?=\W|$)/g, '$1<em>$2</em>')
      .replace(/\[\[([^\]]+)\]\]/g, '<span class="wl">[[$1]]</span>')
      .replace(/\[([^\]\[]+)\]\(([^)\s\[\]"<>]+)\)/g, (m, label, href) =>
        /^https?:\/\//i.test(href) ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : `<span class="wl">${label}</span>`);
  for (const line of lines) {
    if (line.startsWith('```')) {
      closeList();
      out += inCode ? '</code></pre>' : '<pre><code>';
      inCode = !inCode;
      continue;
    }
    if (inCode) { out += esc(line) + '\n'; continue; }
    let m;
    if ((m = /^(#{1,4})\s+(.*)/.exec(line))) { closeList(); out += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; }
    else if ((m = /^\s*[-*]\s+(.*)/.exec(line))) { if (list !== 'ul') { closeList(); out += '<ul>'; list = 'ul'; } out += `<li>${inline(m[1])}</li>`; }
    else if ((m = /^\s*\d+[.)]\s+(.*)/.exec(line))) { if (list !== 'ol') { closeList(); out += '<ol>'; list = 'ol'; } out += `<li>${inline(m[1])}</li>`; }
    else if ((m = /^>\s?(.*)/.exec(line))) { closeList(); out += `<blockquote>${inline(m[1])}</blockquote>`; }
    else if (!line.trim()) closeList();
    else { closeList(); out += `<p>${inline(line)}</p>`; }
  }
  closeList();
  if (inCode) out += '</code></pre>';
  return out;
}

// ---------- helpers ----------
function setHash() { history.replaceState(null, '', '#' + encodeURIComponent(state.selected ?? '') + (state.tab !== 'overview' ? '/' + state.tab : '')); }
function factsRow(p) {
  const models = [...new Set(p.sessions.flatMap((s) => s.models ?? []))];
  const f = [
    p.lastActive && ['Last active', `<b title="${esc(new Date(p.lastActive).toLocaleString())}">${rel(p.lastActive)}</b> <span class="faint">${day(p.lastActive)}</span>`],
    p.firstSeen && ['First seen', `<b>${day(p.firstSeen)}</b> <span class="faint">${rel(p.firstSeen)}</span>`],
    models.length && ['Models', esc(models.join(', '))],
    p.claudeConfig?.mcpServers?.length && ['MCP', esc(p.claudeConfig.mcpServers.join(', '))],
    p.claudeConfig?.allowedTools && ['Allowed tools', `${p.claudeConfig.allowedTools} rules`],
  ].filter(Boolean);
  return f.length ? `<dl class="facts">${f.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>` : '';
}
function pickLabel() {
  return state.output === 'path' ? 'Print path' : state.output === 'command' ? 'Print command' : 'Resume here';
}
/** Newest session that can be resumed from a terminal (server only sets `resume` for those). */
function latest(p) { return p.sessions.find((s) => s.resume && !s.archived); }
/** Delete one session: it goes to the recycle bin (Restore puts it back). Open sessions can't go. */
function delBtn(s, size = 'small') {
  if (s.canDelete === false || !state.cleanable?.includes(s.tool)) return '';
  return ` <button class="btn ${size} del-btn" data-act="del-session" data-tool="${esc(s.tool)}" data-session="${esc(s.id)}" ${s.running ? 'disabled title="Open in its tool: close it first"' : 'title="Move this session to the recycle bin. Restore puts it back; it is gone only when you delete it for good there."'} aria-label="Delete session">Delete</button>`;
}
/** The newest resumable session of each CLI in this project, newest first. */
function latestPerTool(p) {
  const seen = new Set();
  return p.sessions.filter((s) => s.resume && !s.archived && !seen.has(s.tool) && seen.add(s.tool));
}
/** cd + resume the project's latest session, in the tool that made it; `claude --continue` only for a Claude Code project. */
function projectResume(p) {
  return p.sessions.find((s) => s.resume && !s.archived)?.resume ?? (p.tools.includes('claude') ? p.resume : undefined);
}
/** One row per CLI: which one to resume. `attrs` makes the row do the action (choose, open in a window, copy). */
function toolRows(per, attrs) {
  return per.map((s) => `<button class="menu-item" role="menuitem" ${attrs(s)} data-session="${esc(s.id)}" title="${esc(s.title ?? s.id)}">
    <span class="mi-main"><span class="badge ${esc(s.tool)}">${esc(TOOL_LABEL[s.tool] ?? s.tool)}</span> <span class="mi-title">${esc(trunc(s.title ?? s.id, 42))}</span></span>
    <span class="muted small">${esc(rel(s.end ?? s.start))}</span></button>`).join('');
}
/**
 * Resume here (pick mode) or Copy resume cmd, and Resume in new window. With sessions from more than
 * one CLI in the project, each becomes a menu that asks which one to resume.
 */
function resumeButtons(p) {
  const per = latestPerTool(p);
  const term = esc(termLabel());
  const menu = (cls, label, title, rows) => `<div class="menu">
          <button class="btn ${cls}" data-act="menu" aria-haspopup="menu" aria-expanded="false" title="${title}">${label} ▾</button>
          <div class="menu-list" role="menu" hidden><div class="menu-note muted small">Latest session of each tool:</div>${rows}</div>
        </div>`;
  if (state.output) {
    if (state.output === 'path') return '<button class="btn primary" data-act="choose">Print path ↵</button>';
    if (per.length > 1) return menu('primary', 'Print command', 'Choose a session to print its resume command', toolRows(per, () => 'data-act="choose"'));
    if (per.length) return `<button class="btn primary" data-act="choose" data-session="${esc(per[0].id)}">Print command ↵</button>`;
    return '<button class="btn primary" data-act="handoff" data-where="here">Print new session command…</button>';
  }
  let first;
  if (per.length > 1)
    first = state.pick
      ? menu('primary', 'Resume here', 'Pick which tool to resume, in the terminal you started airecall from (Enter opens this)', toolRows(per, () => 'data-act="choose"'))
      : menu('primary', 'Copy resume cmd', 'Pick which tool: copies cd + its resume command', toolRows(per, (s) => `data-act="copy" data-text="${esc(s.resume)}"`));
  else
    first = state.pick
      ? `<button class="btn primary" data-act="choose" data-session="${esc(per[0]?.id ?? '')}" title="${per[0] ? `Close this page and resume the latest ${esc(TOOL_LABEL[per[0].tool] ?? per[0].tool)} session in the terminal you started airecall from (Enter)` : 'Close this page and open a shell in this folder, in the terminal you started airecall from (Enter)'}">${per[0] ? 'Resume here ↵' : 'Open here ↵'}</button>`
      : `<button class="btn primary" data-act="copy-resume" ${projectResume(p) ? '' : 'disabled'} title="cd into folder and resume the latest ${esc(TOOL_LABEL[per[0]?.tool ?? 'claude'] ?? '')} session">Copy resume cmd</button>`;
  const second = per.length > 1
    ? menu('', 'Resume in new window', `Pick which tool to resume in a new ${term} window`, toolRows(per, () => 'data-act="open" data-app="terminal"'))
    : per[0]
      ? `<button class="btn" data-act="open" data-app="terminal" data-session="${esc(per[0].id)}" title="Open a new ${term} window and resume the latest session there">Resume in new window</button>`
      : `<button class="btn" data-act="handoff" data-where="window" title="Start a new session in this folder in a new ${term} window (with a resume prompt or empty; the dialog can switch it to this terminal)">Start new session…</button>`;
  return first + '\n        ' + second;
}
/** Continue in ▾ / Start in ▾: pick any installed CLI (same or different), then choose what to include in a resume prompt or start empty. */
function continueMenu(p) {
  if (state.output === 'path') return '';
  const from = p.sessions[0];
  const hasContext = !!(p.sessions.length || p.prompts?.length || p.memory?.length || p.plans?.length || p.todos?.length || p.instructions?.length);
  const { ready } = startTools();
  const row = (t) => `<div class="menu-row">
            <button class="menu-item" role="menuitem" data-act="ho-pick" data-tool="${esc(t.id)}" data-session="${esc(from?.id ?? '')}" data-where="${state.output ? 'here' : 'window'}" title="${state.output ? 'Print the command for a new session' : `Start a new ${esc(t.label)} session in a new ${esc(termLabel())} window (choose resume prompt or empty)`}"><span class="mi-main"><span class="badge ${esc(t.id)}">${esc(t.short)}</span> ${esc(t.label)}</span></button>
            ${state.pick && !state.output ? `<button class="menu-item mi-here" role="menuitem" data-act="ho-pick" data-tool="${esc(t.id)}" data-session="${esc(from?.id ?? '')}" data-where="here" title="Run it in the terminal you started airecall from">here</button>` : ''}
          </div>`;
  return `<div class="menu">
          <button class="btn" data-act="menu" aria-haspopup="menu" aria-expanded="false" title="Start a new session in any installed AI coding CLI (with a resume prompt or empty)">${state.output ? 'Print for ▾' : hasContext ? 'Continue in ▾' : 'Start in ▾'}</button>
          <div class="menu-list" role="menu" hidden>
            <div class="menu-note muted small">Choose a CLI (then pick what to include, or start empty):</div>
            ${ready.map(row).join('') || '<div class="menu-note muted small">No AI coding CLI found on PATH.</div>'}
            <button class="menu-item" role="menuitem" data-act="discover"><span class="muted">More tools…</span></button>
          </div>
        </div>`;
}
function stat(k, v, s = '') { return `<div class="stat" title="${esc(s ? `${k}: ${v} · ${s}` : `${k}: ${v}`)}"><div class="k">${k}</div><div class="v">${esc(v)}</div>${s ? `<div class="s">${esc(s)}</div>` : ''}</div>`; }
function empty(msg, hint = '') { return `<div class="card" style="padding:28px;text-align:center"><div>${esc(msg)}</div>${hint ? `<div class="muted small" style="margin-top:6px">${esc(hint)}</div>` : ''}</div>`; }
function countBy(arr, fn) { return arr.reduce((a, x) => ((a[fn(x)] = (a[fn(x)] ?? 0) + 1), a), {}); }
function fmt(n) { return typeof n === 'number' ? n.toLocaleString() : n; }
function day(ms) { return ms ? new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : ''; }
function compact(n) { return Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n); }
function bytes(n) { return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`; }
function plain(m) { return String(m ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^\s*(?:[-*+]|\d+\.|#+)\s+/gm, '').replace(/[`*_]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim(); }
function tail(s, n) { s = String(s ?? '').replace(/^… /, ''); return s.length > n ? '…' + s.slice(-(n - 1)).replace(/^\S*\s/, '') : s; }
function trunc(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function rel(ms) {
  if (!ms) return '—';
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  if (d < 86400 * 14) return `${Math.round(d / 86400)}d ago`;
  if (d < 86400 * 60) return `${Math.round(d / 604800)}w ago`;
  return day(ms);
}
function dur(a, b) {
  if (!a || !b || b <= a) return '';
  const m = Math.round((b - a) / 60000);
  return m < 60 ? `${m} min` : m < 1440 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m / 1440)} days span`;
}
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  const ms = msg.length > 50 ? Math.min(9000, msg.length * 60) : 2200;
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied: ' + trunc(text, 70)); }
  catch { toast('Copy failed — ' + text); }
}

// ---------- events ----------
$('#q').addEventListener('input', (e) => onQuery(e.target.value));
$('#refresh').addEventListener('click', () => load(true));
$('#sort').value = state.sort;
$('#sort').addEventListener('change', (e) => {
  state.sort = e.target.value;
  try { localStorage.setItem('airecall.sort', state.sort); } catch {}
  renderList();
});
$('#stats-btn').addEventListener('click', () => showStats());
$('#health-btn').addEventListener('click', () => showHealth());
$('#skills-btn').addEventListener('click', () => showSkills());
$('#global-list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.go === 'skills') showSkills('usage');
  else showMemory(b.dataset.go);
});
$('#global-box').addEventListener('toggle', (e) => { try { localStorage.setItem('globalBox', e.target.open ? '1' : '0'); } catch {} });
$('#bin-btn').addEventListener('click', () => showBin());
$('#archive-btn').addEventListener('click', () => showArchive());
$('#chips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  const f = b.dataset.f;
  state.filters.has(f) ? state.filters.delete(f) : state.filters.add(f);
  renderChips();
  renderList();
});
$('#list').addEventListener('click', (e) => {
  const li = e.target.closest('.item');
  if (li) select(li.dataset.id);
});
$('#detail').addEventListener('change', async (e) => {
  if (e.target.id === 'term-pick') {
    const r = await api('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ terminal: e.target.value || null }) }).catch(() => null);
    if (!r?.ok) return toast(r ? `Not saved: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
    applyTerminal(await r.json());
    return toast(`New windows open in ${termLabel()}`);
  }
  const sel = e.target.closest('select[data-skill-mode]');
  if (sel) skillChange('/api/skills/mode', { id: sel.dataset.id, tool: sel.dataset.tool, mode: sel.value });
});
$('#detail').addEventListener('input', (e) => {
  if (e.target.id !== 'skill-q') return;
  state.skillQ = e.target.value;
  renderSkills(true);
});
$('#detail').addEventListener('click', async (e) => {
  const seg = e.target.closest('[data-days]');
  if (seg) return showStats(Number(seg.dataset.days) || 0);
  const hseg = e.target.closest('[data-hdays]');
  if (hseg) return showHealth(Number(hseg.dataset.hdays) || 0);
  const row = e.target.closest('tr[data-id]');
  if (row) return select(row.dataset.id);
  const tab = e.target.closest('.tab');
  if (tab) {
    state.tab = tab.dataset.tab;
    setHash();
    document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
    $('#pane').innerHTML = renderPane(state.detail);
    return;
  }
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  const p = state.detail;
  switch (b.dataset.act) {
    case 'mem-tab': return showMemory(b.dataset.t);
    case 'mem-project': state.tab = 'memory'; return select(b.dataset.p);
    case 'mem-ask': {
      showSummary();
      const q = $('#ask-q');
      if (!q) return;
      q.value = 'Run airecall memory. For each feedback note, look in my history for sessions after it was saved and judge whether the agent followed it: followed, ignored, or no evidence, with the date and the prompt that shows it. Then list the notes to rewrite, merge or delete.';
      return q.focus();
    }
    case 'back':
      document.querySelector('.app').classList.remove('has-detail');
      break;
    case 'handoff':
      showHandoff(p, b.dataset.session || undefined, undefined, b.dataset.where || undefined);
      break;
    case 'del-session':
      deleteSession(p, b.dataset.tool, b.dataset.session, b);
      break;
    case 'del-mem':
      deleteMemory(p, b.dataset.name, b);
      break;
    case 'archive':
      showArchiveSessions(p);
      break;
    case 'ar-read':
      readArchived(b.dataset.dir);
      break;
    case 'ar-restore':
      archiveRestore(b.dataset.dir, b);
      break;
    case 'ho-pick':
      showHandoff(p, b.dataset.session || undefined, b.dataset.tool || undefined, b.dataset.where || undefined);
      break;
    case 'menu': {
      const list = b.nextElementSibling;
      const open = list.hidden;
      closeMenus();
      list.hidden = !open;
      b.setAttribute('aria-expanded', String(open));
      if (open) list.querySelector('.menu-item')?.focus();
      break;
    }
    case 'move':
      showMove(p);
      break;
    case 'recover':
      showMove(p, true);
      break;
    case 'clean':
      showClean(p, b.dataset.tool || undefined);
      break;
    case 'choose':
      choose(p, b.dataset.session || undefined);
      break;
    case 'copy-resume':
      if (projectResume(p)) copy(projectResume(p));
      break;
    case 'copy':
      copy(b.dataset.text);
      break;
    case 'discover':
      showDiscover();
      break;
    case 'skills':
      showSkills();
      break;
    case 'skill-filter':
      state.skillFilter = b.dataset.f;
      renderSkills();
      break;
    case 'skill-scope':
      state.skillScope = b.dataset.s;
      renderSkills();
      break;
    case 'skill-mode':
      skillChange('/api/skills/mode', { id: b.dataset.id, tool: b.dataset.tool, mode: b.dataset.mode });
      break;
    case 'skill-folder':
      skillChange('/api/skills/reveal', { id: b.dataset.id }, 'Opening the folder…');
      break;
    case 'skill-plugin':
      skillChange('/api/skills/plugin', { plugin: b.dataset.plugin, action: b.dataset.action });
      break;
    case 'skill-remove':
      confirmSkillRemove(b.dataset.id);
      break;
    case 'skill-uninstall':
      confirmPluginUninstall(b.dataset.plugin);
      break;
    case 'open': {
      const r = await api('/api/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, app: b.dataset.app, sessionId: b.dataset.session || undefined }) });
      const d = r.ok ? await r.json().catch(() => ({})) : {};
      const term = d.terminal ?? termLabel();
      toast(!r.ok ? `Could not open: ${(await errText(r)) || r.status}`
        : d.note ? d.note
        : b.dataset.app === 'terminal' ? (b.dataset.session ? `Opening ${term} and resuming…` : `Opening ${term} and starting a session…`)
        : b.dataset.app === 'shell' ? `Opening ${term} in the folder…`
        : b.dataset.app === 'folder' ? 'Opening the folder…' : 'Opening VS Code…');
      break;
    }
    case 'view': {
      const r = await api('/api/file?path=' + encodeURIComponent(b.dataset.path));
      const text = r.ok ? await r.text() : 'Cannot read file.';
      const name = b.querySelector('.fname').textContent;
      $('#viewer').innerHTML = `<div class="card viewer"><header><span>${esc(name)}</span><button class="btn small" data-act="close-viewer">Close</button></header>${
        name.endsWith('.md') ? `<div class="md">${md(text)}</div>` : `<pre>${esc(text)}</pre>`
      }</div>`;
      $('#viewer').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      break;
    }
    case 'close-viewer':
      $('#viewer').innerHTML = '';
      break;
    case 'trace':
      showTrace(p, b.dataset.session);
      break;
    case 'trace-more':
      renderTrace(Math.min(state.trace.turns.length, $('#viewer').querySelectorAll('.turn').length + 30));
      break;
  }
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input') && !['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
  if (e.target.matches('input, select') && e.key === 'Enter') return;
  if (e.key === 'Enter' && state.pick && state.detail?.exists && e.target === document.body) {
    e.preventDefault();
    // sessions from several CLIs: Enter asks which one (the Resume here menu) instead of guessing
    if (state.output) document.querySelector('#detail .actions .primary')?.click();
    else if (latestPerTool(state.detail).length > 1) document.querySelector('#detail .actions [data-act="menu"]')?.click();
    else choose(state.detail, latest(state.detail)?.id);
  }
  else if (e.key === '/') { e.preventDefault(); $('#q').focus(); }
  else if (e.key === 'Escape') { $('#q').blur(); }
  else if (e.key === 'r' && !e.metaKey && !e.ctrlKey) load(true);
  else if (e.key === 's' && !e.metaKey && !e.ctrlKey) showStats();
  else if (e.key === 'h' && !e.metaKey && !e.ctrlKey) showHealth();
  else if (e.key === 'k' && !e.metaKey && !e.ctrlKey) showSkills();
  else if (e.key === 'm' && !e.metaKey && !e.ctrlKey) showMemory();
  else if (e.key === 'b' && !e.metaKey && !e.ctrlKey) showBin();
  else if (e.key === 'a' && !e.metaKey && !e.ctrlKey) showArchive();
  else if (e.key === 'u' && !e.metaKey && !e.ctrlKey && state.lastBinned) cleanUndo(state.lastBinned); // cleared once it worked: u again retries
  else if (e.key === '?') showMore();
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const ids = visible().map((p) => p.id);
    if (!ids.length) return;
    const i = ids.indexOf(state.selected);
    const next = e.key === 'ArrowDown' ? Math.min(ids.length - 1, i + 1) : Math.max(0, i - 1);
    select(ids[i < 0 ? 0 : next]);
  }
});

/** Tool catalog from tools.json (via /api/config): labels, badge colors, filter chips. */
/** Which terminal new windows open in (More → Terminal). */
function applyTerminal(cfg) {
  if (Array.isArray(cfg?.terminals)) state.terminals = cfg.terminals;
  if (cfg?.terminal) state.terminal = cfg.terminal;
  if ('terminalSet' in (cfg ?? {})) state.terminalSet = cfg.terminalSet;
}
function termLabel() {
  return state.terminals?.find((t) => t.id === state.terminal)?.label ?? 'terminal';
}
function closeMenus() {
  document.querySelectorAll('.menu-list').forEach((m) => (m.hidden = true));
  document.querySelectorAll('[data-act="menu"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}
document.addEventListener('click', (e) => {
  // a click outside a menu, or on one of its items, closes it
  if (!e.target.closest?.('.menu') || e.target.closest?.('.menu-item')) closeMenus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.querySelector('.menu-list:not([hidden])')) { closeMenus(); e.stopPropagation(); }
}, true);

function applyCatalog(tools) {
  state.tools = tools.filter((t) => /^[a-z][a-z0-9-]*$/.test(t.id) && /^#[0-9a-fA-F]{6}$/.test(t.color));
  for (const t of state.tools) {
    TOOL_LABEL[t.id] = t.label;
    TOOL_SHORT[t.id] = t.short;
  }
  // one <style> for the badge colors, replaced (not added again) when a rescan reloads the catalog
  const style = document.getElementById('tool-colors') ?? document.head.appendChild(Object.assign(document.createElement('style'), { id: 'tool-colors' }));
  style.textContent = state.tools.map((t) => `.badge.${t.id}{--c:${t.color}}`).join('\n');
  // chips: running, memory, one per tool in the catalog (shown only when a project uses it), missing
  const keep = FILTERS.filter((f) => f.id === 'running' || f.id === 'memory');
  const missing = FILTERS.filter((f) => f.id === 'missing');
  const toolChips = state.tools.filter((t) => t.reads).map((t) => ({ id: t.id, label: t.label, test: (p) => p.tools.includes(t.id) }));
  FILTERS.splice(0, FILTERS.length, ...keep, ...toolChips, ...missing);
}

// ---------- modal: Discover / New project / Continue in ----------
function openModal(html) {
  state.binOpen = false; // showBin sets it again after
  $('#modal .modal-card').innerHTML = html;
  $('#modal').hidden = false;
  const card = $('#modal .modal-card');
  (card.querySelector('input') ?? card.querySelector('button.primary') ?? card.querySelector('button'))?.focus();
}
function closeModal() { $('#modal').hidden = true; $('#modal .modal-card').innerHTML = ''; state.binOpen = false; }

function showDiscover() {
  const tools = [...(state.tools ?? [])].sort((a, b) => (b.installed === true) - (a.installed === true) || b.reads - a.reads || a.label.localeCompare(b.label));
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Discover AI coding tools</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p class="muted small">AI Recall finds sessions from the tools marked “read”. To install one, copy its official command and run it in your terminal: AI Recall never installs anything itself. Missing a tool? Add a line to <code>tools.json</code> in the AI Recall repo.</p>
    <div class="disc-grid">${tools.map((t) => `
      <div class="card disc">
        <div class="disc-top"><span class="badge ${esc(t.id)}">${esc(t.short)}</span><b>${esc(t.label)}</b></div>
        <div class="s-sub">${esc(t.maker)} · ${t.reads ? 'sessions read by AI Recall' : 'not read yet'}${t.installed === true ? ' · <span class="ok-text">installed</span>' : t.installed === false ? ' · not installed' : ''}</div>
        ${t.install ? `<code class="disc-cmd" title="${esc(t.install)}">${esc(t.install)}</code>` : ''}
        <div class="disc-btns">
          <a class="btn small" href="${esc(t.home)}" target="_blank" rel="noopener noreferrer">Website ↗</a>
          ${t.install ? `<button class="btn small" data-act="copy" data-text="${esc(t.install)}">Copy install command</button>` : ''}
        </div>
      </div>`).join('')}
    </div>`);
}

/** Tools that can start a session: `ready` are on PATH (or can't be checked), `missing` are not. */
function startTools() {
  const all = (state.tools ?? []).filter((t) => t.canStart).sort((a, b) => a.label.localeCompare(b.label));
  return { ready: all.filter((t) => t.installed !== false), missing: all.filter((t) => t.installed === false) };
}

/** Collapsed list of the tools that aren't installed, with their install commands to copy. */
function missingTools(missing, open = false) {
  if (!missing.length) return '';
  return `<details class="not-installed"${open ? ' open' : ''}><summary class="muted small">Not installed here (${missing.length}): ${esc(missing.map((t) => t.label).join(', '))}</summary>
    <div class="handoff-list">${missing.map((t) => `
      <div class="handoff-row">
        <span class="badge ${esc(t.id)}">${esc(t.short)}</span><span class="rr-main">${esc(t.label)}</span>
        ${t.install ? `<button class="btn small" data-act="copy" data-text="${esc(t.install)}" title="${esc(t.install)}">Copy install command</button>` : ''}
        <a class="btn small" href="${esc(t.home)}" target="_blank" rel="noopener noreferrer">Website ↗</a>
      </div>`).join('')}
    </div>
    <p class="muted small">Install one in your terminal, then press ↻ (Rescan) so AI Recall sees it.</p>
  </details>`;
}

function toolOptions(selected) {
  const { ready } = startTools();
  if (!ready.length) return '<option value="" disabled selected>No AI coding CLI found on PATH</option>';
  const sel = ready.some((t) => t.id === selected) ? selected : ready[0].id;
  return ready.map((t) => `<option value="${esc(t.id)}" ${t.id === sel ? 'selected' : ''}>${esc(t.label)}</option>`).join('');
}

function showNewProject() {
  openModal(`
    <header class="modal-head"><h2 id="modal-title">New project</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <label class="field">Folder
      <div class="row"><input id="np-path" type="text" placeholder="${state.platform === 'win32' ? 'C:\\Users\\you\\code\\project' : '/Users/you/code/project'}" autocomplete="off" spellcheck="false"><button class="btn" data-act="np-browse">Choose…</button></div>
    </label>
    ${state.output === 'path' ? '' : `<label class="field">Tool <select id="np-tool">${toolOptions('claude')}</select></label>
    ${missingTools(startTools().missing, !startTools().ready.length)}`}
    ${state.output ? '' : `<p class="muted small">Starts a fresh session of the tool in that folder.${state.pick ? ' “Start here” uses the terminal you ran airecall from.' : ''}</p>`}
    <div class="modal-actions">
      ${state.pick ? `<button class="btn primary" data-act="np-go" data-where="here">${state.output ? pickLabel() : 'Start here ↵'}</button>` : ''}
      ${state.output ? '' : `<button class="btn ${state.pick ? '' : 'primary'}" data-act="np-go" data-where="window">New window</button>`}
    </div>`);
}

function showHandoff(p, sessionId, preTool, preWhere) {
  if (state.output === 'path') return;
  const s = (sessionId && p.sessions.find((x) => x.id === sessionId)) || p.sessions[0];
  const { ready: tools, missing } = startTools();
  const pickTool = (preTool && tools.some((t) => t.id === preTool) ? preTool : undefined)
    ?? p.tools.find((t) => tools.some((x) => x.id === t))
    ?? tools[0]?.id;
  const where = state.output ? 'here' : preWhere || (state.pick ? 'here' : 'window');
  const recent = (p.prompts ?? []).filter((x) => x.text.trim().length > 3 && !/^[/!]/.test(x.text)).slice(0, 10);
  const mem = (p.memory ?? []).filter((m) => m.type !== 'reference').slice(0, 15);
  const openTodos = (p.todos ?? []).filter((t) => !/^(done|completed|cancelled)$/i.test(t.status));
  const plans = (p.plans ?? []).slice(0, 3);
  const instructions = p.instructions ?? [];
  const otherCount = Math.min(10, Math.max(0, p.sessions.length - 1));
  const sections = [
    p.sessions.length && {
      key: 'session',
      label: p.sessions.length > 1 ? 'Session summary' : `Latest session (${TOOL_LABEL[s.tool] ?? s.tool})`,
      sub: p.sessions.length > 1 ? 'last request, last reply, commits and transcript link' : `${trunc(s.title ?? s.firstPrompt ?? s.id, 70)} · last request, reply and transcript link`,
      extra: p.sessions.length > 1
        ? `<select id="ho-session" style="margin-top:6px;max-width:100%">${p.sessions.slice(0, 30).map((x) => `<option value="${esc(x.id)}" ${x.id === s?.id ? 'selected' : ''}>${esc(`${TOOL_LABEL[x.tool] ?? x.tool} · ${trunc(x.title ?? x.firstPrompt ?? x.id, 55)}${x.end || x.start ? ` (${rel(x.end ?? x.start)})` : ''}`)}</option>`).join('')}</select>`
        : '',
    },
    recent.length && { key: 'prompts', label: `Recent prompts (${recent.length})`, sub: 'your most recent requests in this folder' },
    mem.length && { key: 'memory', label: `Memory & rules (${mem.length})`, sub: trunc(mem.map((m) => m.name).join(', '), 90) },
    (openTodos.length || plans.length) && {
      key: 'plans',
      label: `Plans & open todos (${[plans.length && `${plans.length} plan${plans.length === 1 ? '' : 's'}`, openTodos.length && `${openTodos.length} todo${openTodos.length === 1 ? '' : 's'}`].filter(Boolean).join(', ')})`,
      sub: 'unfinished checklist items and agent plan notes',
    },
    otherCount && { key: 'others', label: `Other sessions list (${otherCount})`, sub: 'titles and transcript paths of earlier sessions here' },
    instructions.length && { key: 'instructions', label: `Agent instruction files (${instructions.length})`, sub: trunc(instructions.map((i) => i.name).join(', '), 90) },
  ].filter(Boolean);
  const hasContext = sections.length > 0;
  state.ho = { p, where, hasContext };
  openModal(`
    <header class="modal-head"><h2 id="modal-title">New session in ${esc(p.name)}</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <label class="field">CLI <select id="ho-tool">${toolOptions(pickTool)}</select></label>
    ${state.pick && !state.output ? `<label class="field">Open in <select id="ho-where"><option value="here" ${where === 'here' ? 'selected' : ''}>This terminal</option><option value="window" ${where === 'window' ? 'selected' : ''}>New ${esc(termLabel())} window</option></select></label>` : ''}
    ${hasContext ? `
      <p class="small">Include a resume prompt (<code>.airecall/HANDOFF.md</code>, git-ignored) with what you pick below, or start an empty session.</p>
      <div class="mv-sec">${sections.map((x) => `
        <div class="mv-row"><input type="checkbox" id="ho-inc-${x.key}" class="ho-inc" data-key="${x.key}" checked>
          <span><label for="ho-inc-${x.key}" style="cursor:pointer;display:block"><b>${esc(x.label)}</b><span class="s-sub">${esc(x.sub)}</span></label>${x.extra || ''}</span></div>`).join('')}</div>
      <p id="ho-hint" class="muted small"></p>`
      : `<p class="muted small">No saved sessions, prompts, memory, plans or instruction files in this folder yet.</p>`}
    ${missingTools(missing, !tools.length)}
    <div class="modal-actions">
      <button class="btn ${hasContext ? '' : 'primary'}" data-act="ho-go" data-mode="new" ${tools.length ? '' : 'disabled'}>${state.output ? 'Print command' : 'Start empty'}</button>
      ${hasContext ? `<button class="btn primary" id="ho-go-prompt" data-act="ho-go" data-mode="handoff" ${tools.length ? '' : 'disabled'}>${state.output ? 'Write handoff and print command' : 'Start with resume prompt'}</button>` : ''}
    </div>`);
  handoffUpdate();
}

function handoffUpdate() {
  const tool = $('#ho-tool')?.value;
  const t = startTools().ready.find((x) => x.id === tool);
  const boxes = [...document.querySelectorAll('.ho-inc')];
  const sessBox = boxes.find((x) => x.dataset.key === 'session');
  const sessSel = $('#ho-session');
  if (sessSel) sessSel.disabled = !!sessBox && !sessBox.checked;
  const picked = boxes.filter((x) => x.checked).length;
  const promptBtn = $('#ho-go-prompt');
  if (promptBtn) promptBtn.disabled = !t || picked === 0;
  const hint = $('#ho-hint');
  if (hint) {
    hint.textContent = !picked
      ? 'Select at least one item to include a resume prompt.'
      : t && !t.canPrompt
        ? `${t.label} has no opening-prompt flag: once it opens, type “read .airecall/HANDOFF.md”.`
        : '';
  }
}

// ---------- Move to…: a project's Claude Code sessions, memory and (optionally) folder ----------
function showMove(p, recover = false) {
  state.move = { id: p.id, name: p.name, plan: null, recover };
  const parent = p.path.replace(/[\\/][^\\/]+[\\/]?$/, '') + (state.platform === 'win32' ? '\\' : '/');
  const sug = p.suggest ?? [];
  openModal(`
    <header class="modal-head"><h2 id="modal-title">${recover ? 'Recover' : 'Move'} ${esc(p.name)}</h2><button class="btn small" data-act="close-modal">Close</button></header>
    ${recover
      ? `<p class="muted small"><code>${esc(p.display ?? p.path)}</code> is gone. If you moved or renamed it, pick where it is now: its Claude Code sessions, memory and settings follow it, and AI Recall lists its history there from now on. You see what will change before anything does, and Undo puts it back. If you deleted it on purpose, use Delete instead.</p>
         ${sug.length ? `<p class="small">Is it one of these? ${sug.map((x) => `<button class="btn small" data-act="mv-suggest" data-path="${esc(x.path)}">${esc(x.shown)}</button>`).join(' ')}</p>` : '<p class="muted small">No folder with a similar name nearby.</p>'}`
      : `<p class="muted small">Now in <code>${esc(p.display ?? p.path)}</code>. Claude Code files its sessions and memory by folder, so they need to move with the project. You see what will change before anything does, and Undo puts it back.</p>`}
    <label class="field">${recover ? 'Where it is now' : 'New folder'}
      <div class="row"><input id="mv-to" type="text" value="${esc(p.exists ? parent : sug[0]?.path ?? '')}" placeholder="${state.platform === 'win32' ? 'C:\\Users\\you\\code\\project' : '/Users/you/code/project'}" autocomplete="off" spellcheck="false"><button class="btn" data-act="np-browse" data-target="#mv-to">Choose…</button><button class="btn" data-act="mv-plan">Preview</button></div>
    </label>
    <div id="mv-plan"></div>`);
  const i = $('#mv-to');
  i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); movePlan(); } });
  i.focus();
  i.setSelectionRange(i.value.length, i.value.length);
  if (recover && sug.length) movePlan();
}

async function movePlan() {
  const to = $('#mv-to')?.value.trim();
  if (!to) return toast('Type or choose the new folder');
  $('#mv-plan').innerHTML = '<p class="muted small">Checking…</p>';
  const r = await api('/api/move/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: state.move.id, to }) }).catch(() => null);
  if (!r?.ok) return ($('#mv-plan').innerHTML = `<p class="bad-text small">${esc(r ? (await errText(r)) || r.status : 'AI Recall is not running')}</p>`);
  const d = await r.json();
  state.move.plan = d.plan;
  renderMovePlan(d.plan, d.recent ?? []);
}

function renderMovePlan(pl, recent) {
  const whole = pl.canMoveFolder || pl.alreadyMoved; // the project itself moves: take everything by default
  const when = (s) => (s.end || s.start ? new Date(s.end ?? s.start).toLocaleDateString() : '');
  const sessions = pl.sessions.map((s) => `
    <label class="mv-row"><input type="checkbox" class="mv-s" value="${esc(s.id)}" ${whole && !s.live ? 'checked' : ''} ${s.live ? 'disabled' : ''}>
      <span><b>${esc(s.title ?? s.id)}</b> <span class="muted small">${esc(when(s))}</span>${s.live ? ' <span class="tag t-remove" title="Running, or written to in the last two minutes">open: close it first</span>' : ''}
      ${s.lastPrompt ? `<span class="s-sub">${esc(trunc(s.lastPrompt, 140))}</span>` : ''}</span></label>`).join('');
  const memory = pl.memory.map((m) => `
    <label class="mv-row"><input type="checkbox" class="mv-m" value="${esc(m.name)}" ${whole && !m.conflict ? 'checked' : ''} ${m.conflict ? 'disabled' : ''}>
      <span><b class="mono">${esc(m.name)}</b>${m.conflict ? ' <span class="tag t-remove">the new folder has one by that name</span>' : ''}${m.pointer ? `<span class="s-sub">${esc(trunc(m.pointer.replace(/^[-*]\s*/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'), 140))}</span>` : ''}</span></label>`).join('');
  const all = (cls, n) => (n > 1 ? ` <button class="btn small" data-act="mv-all" data-cls="${cls}">All / none</button>` : '');
  $('#mv-plan').innerHTML = `
    ${pl.problems.map((x) => `<p class="bad-text small">${esc(x)}</p>`).join('')}
    ${pl.problems.length ? '' : `
    <div class="mv-sec">
      ${pl.alreadyMoved
        ? `<div class="mv-row"><b class="ok-text mv-mark">✓</b><span><b>Found it there</b><span class="s-sub">Its sessions, memory and settings follow it; what still names the old path shows under this one.</span></span></div>`
        : `<label class="mv-row"><input type="checkbox" id="mv-folder" ${pl.canMoveFolder ? 'checked' : 'disabled'}><span><b>Also move the folder and its files</b><span class="s-sub">${esc(pl.folderNote)}</span></span></label>`}
    </div>
    <h3 class="section-title">Claude Code sessions <span class="muted">${pl.sessions.length}</span>${all('mv-s', pl.sessions.length)}</h3>
    <div class="mv-sec">${sessions || '<p class="muted small">No Claude Code session transcripts here.</p>'}</div>
    ${pl.sessions.length ? `<p class="muted small">Each one moves to the new folder's list in Claude Code, so <code>claude --resume</code> finds it there. Its working folder is updated${whole ? ', including paths inside the project' : ''}.</p>` : ''}
    <h3 class="section-title">Claude Code memory <span class="muted">${pl.memory.length}</span>${all('mv-m', pl.memory.length)}</h3>
    <div class="mv-sec">${memory || '<p class="muted small">No memory files.</p>'}</div>
    ${pl.memory.length ? '<p class="muted small">Ticked files move with their line in MEMORY.md.</p>' : ''}
    <ul class="mv-notes small">
      ${pl.claudeConfig && whole ? "<li>Its Claude Code settings in <code>~/.claude.json</code> (trust, allowed tools, MCP servers) are copied to the new path.</li>" : ''}
      ${pl.notMoved.map((x) => `<li class="muted">${esc(x)}</li>`).join('')}
      <li class="muted">Everything it replaces is kept in <code>~/.airecall/moved/</code> first. Nothing is deleted.</li>
    </ul>
    <div class="modal-actions"><span id="mv-count" class="muted small"></span><button class="btn primary" data-act="mv-go">${state.move?.recover ? 'Recover' : 'Move'}</button></div>`}
    ${recent.length ? `<h3 class="section-title">Recent moves</h3>${recent.map((m) => `<div class="mv-row"><span>${esc(new Date(m.at).toLocaleString())}: ${esc(m.fromShown ?? m.from)} → ${esc(m.toShown ?? m.to)} <span class="muted small">(${m.sessions} session${m.sessions === 1 ? '' : 's'}, ${m.memory} memory${m.folder ? ', folder' : ''})</span></span>${m.undone ? '<span class="muted small">undone</span>' : `<button class="btn small" data-act="mv-undo" data-id="${esc(m.id)}">Undo</button>`}</div>`).join('')}` : ''}`;
  moveCount();
}

function moveCount() {
  const c = $('#mv-count');
  if (!c) return;
  const s = document.querySelectorAll('.mv-s:checked').length, m = document.querySelectorAll('.mv-m:checked').length, f = $('#mv-folder')?.checked;
  const already = state.move?.plan?.alreadyMoved;
  const parts = [already && 'its history and settings', f && 'the folder', s && `${s} session${s === 1 ? '' : 's'}`, m && `${m} memory file${m === 1 ? '' : 's'}`].filter(Boolean);
  c.textContent = parts.length ? `${already ? 'Brings over' : 'Moves'} ${parts.join(', ')}` : 'Nothing selected';
  $('[data-act="mv-go"]').disabled = !parts.length;
}

async function moveGo(b) {
  const pl = state.move?.plan;
  if (!pl) return;
  const body = { id: state.move.id, to: pl.to, folder: !!$('#mv-folder')?.checked, sessions: [...document.querySelectorAll('.mv-s:checked')].map((x) => x.value), memory: [...document.querySelectorAll('.mv-m:checked')].map((x) => x.value) };
  b.disabled = true;
  b.textContent = state.move.recover ? 'Recovering…' : 'Moving…';
  const r = await api('/api/move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (!r?.ok) {
    b.disabled = false;
    b.textContent = state.move.recover ? 'Recover' : 'Move';
    return toast(r ? `Not ${state.move.recover ? 'recovered' : 'moved'}: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  const what = [d.folder && 'The folder', d.sessions && `${d.sessions} session${d.sessions === 1 ? '' : 's'}`, d.memory && `${d.memory} memory file${d.memory === 1 ? '' : 's'}`].filter(Boolean).join(', ');
  openModal(`
    <header class="modal-head"><h2 id="modal-title">${state.move.recover ? 'Recovered' : 'Moved'} ${esc(state.move.name)}</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p>${what ? `${esc(what)} now in` : 'Its history now shows under'} <code>${esc(d.toShown ?? d.to)}</code>.</p>
    <p class="muted small">The originals are in <code>${esc(d.backup)}</code>. Undo puts everything back, except a session you have used since.</p>
    <div class="modal-actions"><button class="btn" data-act="mv-undo" data-id="${esc(d.id)}">Undo</button><button class="btn primary" data-act="close-modal">Done</button></div>`);
  await load(true);
  if (d.projectId) select(d.projectId);
}

async function moveUndo(id, b) {
  if (b) { b.disabled = true; b.textContent = 'Undoing…'; }
  const r = await api('/api/move/undo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => null);
  if (!r?.ok) {
    if (b) { b.disabled = false; b.textContent = 'Undo'; }
    return toast(r ? `Could not undo: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  closeModal();
  toast(d.skipped?.length ? `Undone, except: ${d.skipped.join('; ')}` : 'Move undone: everything is back where it was');
  await load(true);
  if (d.projectId) select(d.projectId);
}

// ---------- Clean up / Delete: sessions, agent folders in the project, what the tools keep in your home folder ----------
function showClean(p, tool) {
  state.clean = { id: p.id, name: p.name, exists: p.exists, plan: null, tools: p.tools ?? [], tool };
  openModal(`
    <header class="modal-head"><h2 id="modal-title">${p.exists ? 'Clean up' : 'Delete'} ${esc(p.name)}</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p class="muted small">${p.exists
      ? "Pick what to delete. The project's own files are not touched: only its AI sessions, its agent folders (.claude, .codex…) and what the tools keep about it in your home folder."
      : `<code>${esc(p.display ?? p.path)}</code> is gone. This removes what the AI tools still keep about it.`}
      It goes to the <a href="#" data-act="bin">recycle bin</a> first: Restore puts it back until you delete it for good there.</p>
    <div id="cl-plan"><p class="muted small">Checking…</p></div>`);
  cleanPlan();
}

async function cleanPlan() {
  const r = await api('/api/clean/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: state.clean.id }) }).catch(() => null);
  if (!r?.ok) return ($('#cl-plan').innerHTML = `<p class="bad-text small">${esc(r ? (await errText(r)) || r.status : 'AI Recall is not running')}</p>`);
  const d = await r.json();
  state.clean.plan = d.plan;
  renderCleanPlan(d.plan, d.recent ?? []);
}

function renderCleanPlan(pl, recent) {
  const when = (x) => (x.end || x.start ? new Date(x.end ?? x.start).toLocaleDateString() : '');
  const row = (x) => `
    <label class="mv-row"><input type="checkbox" class="cl-i" value="${esc(x.key)}" data-group="${x.group}" ${x.tool ? `data-tool="${esc(x.tool)}"` : ''} ${x.needs ? `data-needs="${esc(x.needs)}"` : ''} ${x.on && !x.blocked ? 'checked' : ''} ${x.blocked ? 'disabled' : ''}>
      <span><span class="cl-line">${x.group === 'session' && x.tool ? `<span class="badge ${esc(x.tool)}">${esc(TOOL_LABEL[x.tool] ?? x.tool)}</span> ` : ''}<b class="${x.group === 'project' ? 'mono' : ''}">${esc(trunc(x.label, 90))}</b> <span class="muted small">${esc([when(x), x.bytes ? bytes(x.bytes) : ''].filter(Boolean).join(' · '))}</span>${x.blocked ? ` <span class="tag t-remove">${esc(x.blocked)}</span>` : ''}</span>
      ${x.sub ? `<span class="s-sub">${esc(trunc(x.sub, 160))}</span>` : ''}
      ${x.group === 'home' && x.shown.length ? `<span class="s-sub mono">${esc(x.shown.join(', '))}</span>` : ''}</span></label>`;
  const sec = (group, title, empty) => {
    const xs = pl.items.filter((x) => x.group === group);
    if (!xs.length && !empty) return '';
    return `<h3 class="section-title">${title} <span class="muted">${xs.length}</span>${xs.length > 1 ? ` <button class="btn small" data-act="cl-all" data-group="${group}">All / none</button>` : ''}</h3>
      <div class="mv-sec">${xs.map(row).join('') || `<p class="muted small">${empty}</p>`}</div>`;
  };
  // one tool only: its sessions and what it keeps in your home folder, never the project folder
  const own = [...new Set(pl.items.filter((x) => x.tool && x.group !== 'project').map((x) => x.tool))];
  const all = [...new Set([...own, ...state.clean.tools])];
  const chooser = all.length > 1 ? `
    <div class="cl-tools"><span class="muted small">Delete for:</span>
      <button class="btn small" data-act="cl-tool" data-tool="" aria-pressed="true">Everything</button>
      ${all.map((t) => `<button class="btn small" data-act="cl-tool" data-tool="${esc(t)}" aria-pressed="false" ${own.includes(t) ? '' : `disabled title="${esc(TOOL_LABEL[t] ?? t)} keeps its sessions in its own database: delete them in ${esc(TOOL_LABEL[t] ?? t)}"`}><span class="badge ${esc(t)}">${esc(TOOL_LABEL[t] ?? t)}</span> only</button>`).join('')}
    </div><p id="cl-tool-note" class="muted small"></p>` : '';
  $('#cl-plan').innerHTML = `
    ${chooser}
    ${sec('session', 'Sessions', 'No sessions AI Recall can delete.')}
    ${pl.exists ? sec('project', 'In the project folder', 'No agent folders or files in it.') : ''}
    ${sec('home', 'In your home folder', '')}
    ${sec('memory', "Claude Code's memory notes, one by one", '')}
    <ul class="mv-notes small">${pl.notCleaned.map((x) => `<li class="muted">${esc(x)}</li>`).join('')}</ul>
    ${pl.items.some((x) => x.group === 'session' && x.shown.length) ? `<label class="mv-row cl-keep"><input type="checkbox" id="cl-keep"><span><span class="cl-line"><b>Keep a copy of the conversations</b></span><span class="s-sub">in the archive (${esc(state.archiveDir)}): a readable .md and the exact files, so you can read them or put them back even after the recycle bin is emptied</span></span></label>` : ''}
    <p id="cl-warn" class="small warn-text" hidden></p>
    ${pl.items.length ? '<div class="modal-actions"><span id="cl-count" class="muted small"></span><button class="btn danger" data-act="cl-go">Delete</button></div>' : ''}
    ${recent.length ? `<h3 class="section-title">In the recycle bin <button class="btn small" data-act="bin">Open the bin</button></h3>${recent.map((c) => `<div class="mv-row"><span>${esc(new Date(c.at).toLocaleString())} <span class="muted small">(${esc(cleanWhat(c))})</span></span>${c.undone ? '<span class="muted small">restored</span>' : `<button class="btn small" data-act="cl-undo" data-id="${esc(c.id)}">Restore</button>`}</div>`).join('')}` : ''}`;
  cleanCount();
  if (state.clean.tool) cleanForTool(state.clean.tool);
}

/** Tick only one tool's sessions and home-folder entries (none in the project folder); '' = the default picks. */
function cleanForTool(tool) {
  const pl = state.clean?.plan;
  if (!pl) return;
  const own = pl.items.some((x) => x.tool === tool && x.group !== 'project');
  document.querySelectorAll('[data-act="cl-tool"]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.tool === (own ? tool : ''))));
  for (const box of document.querySelectorAll('.cl-i:not(:disabled)')) {
    const item = pl.items.find((i) => i.key === box.value);
    box.checked = tool ? own && box.dataset.group !== 'project' && box.dataset.group !== 'memory' && box.dataset.tool === tool : !!item?.on;
  }
  const name = TOOL_LABEL[tool] ?? tool;
  const note = $('#cl-tool-note');
  if (note) note.textContent = !tool ? '' : own
    ? `Only ${name}: its sessions here and what it keeps about this folder in your home folder. The project folder and the other tools are left alone.`
    : `${name} keeps its sessions in its own database, so AI Recall can't delete them here: do it in ${name}. Nothing is ticked.`;
  cleanCount();
}

function cleanWhat(c) {
  return [c.sessions && `${c.sessions} session${c.sessions === 1 ? '' : 's'}`, c.project && `${c.project} in the project`, c.home && `${c.home} in your home folder`, c.memory && `${c.memory} memory note${c.memory === 1 ? '' : 's'}`].filter(Boolean).join(', ') + (c.bytes ? ` (${bytes(c.bytes)})` : '');
}

function cleanCount() {
  const c = $('#cl-count');
  if (!c) return;
  const on = [...document.querySelectorAll('.cl-i:checked')];
  const n = (g) => on.filter((x) => x.dataset.group === g).length;
  const size = on.reduce((t, x) => t + (state.clean.plan.items.find((i) => i.key === x.value)?.bytes ?? 0), 0);
  c.textContent = on.length ? `Deletes ${cleanWhat({ sessions: n('session'), project: n('project'), home: n('home'), memory: n('memory'), bytes: size })}` : 'Nothing selected';
  $('[data-act="cl-go"]').disabled = !on.length;
  // what the conversations' text becomes: the bin keeps it until Delete for good, a kept copy keeps it after
  const conv = on.filter((x) => x.dataset.group === 'session' && state.clean.plan.items.find((i) => i.key === x.value)?.shown.length);
  const w = $('#cl-warn');
  if (w) {
    const keep = $('#cl-keep')?.checked;
    const cb = conv.reduce((t, x) => t + (state.clean.plan.items.find((i) => i.key === x.value)?.bytes ?? 0), 0);
    w.hidden = !conv.length;
    w.textContent = !conv.length ? '' : keep
      ? `${conv.length} conversation${conv.length === 1 ? ' (' + bytes(cb) + ') goes' : 's (' + bytes(cb) + ') go'} to the recycle bin, and a copy stays in the archive.`
      : `${conv.length} conversation${conv.length === 1 ? ' (' + bytes(cb) + ') goes' : 's (' + bytes(cb) + ') go'} to the recycle bin. Restore brings them back; after Delete for good they can't be read or resumed. Tick "Keep a copy" to keep them anyway.`;
  }
}

/** A home folder that holds a tool's sessions goes only with all of them. */
function cleanLink(box) {
  if (box.dataset.needs && box.checked) document.querySelectorAll(`.cl-i[data-group="session"][data-tool="${CSS.escape(box.dataset.needs)}"]:not(:disabled)`).forEach((x) => (x.checked = true));
  if (box.dataset.group === 'session' && !box.checked) document.querySelectorAll(`.cl-i[data-needs="${CSS.escape(box.dataset.tool ?? '')}"]`).forEach((x) => (x.checked = false));
}

async function cleanGo(b) {
  const pl = state.clean?.plan;
  if (!pl) return;
  const items = [...document.querySelectorAll('.cl-i:checked')].map((x) => x.value);
  b.disabled = true;
  b.textContent = 'Deleting…';
  const keep = !!$('#cl-keep')?.checked;
  const r = await api('/api/clean', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: state.clean.id, items, keep }) }).catch(() => null);
  if (!r?.ok) {
    b.disabled = false;
    b.textContent = 'Delete';
    return toast(r ? `Nothing deleted: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  openModal(`
    <header class="modal-head"><h2 id="modal-title">${state.clean.exists ? 'Cleaned up' : 'Deleted'} ${esc(state.clean.name)}</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p>Moved to the recycle bin: ${esc(cleanWhat(d))}.${d.projectId ? '' : ' Nothing is left of it, so it is gone from the list.'}</p>
    ${d.kept ? `<p class="small">A copy of ${d.kept.count} conversation${d.kept.count === 1 ? '' : 's'} is in the <a href="#" data-act="archive-open">archive</a> (<code>${esc(d.kept.archive)}</code>).${d.kept.skipped?.length ? ` Not copied: ${esc(d.kept.skipped.join('; '))}` : ''}</p>` : ''}
    ${d.projectId && d.still?.length ? `<p class="small">Still in the list because of what is left:</p><ul class="small">${d.still.slice(0, 12).map((x) => `<li>${esc(x)}</li>`).join('')}${d.still.length > 12 ? `<li class="muted">…and ${d.still.length - 12} more</li>` : ''}</ul>` : ''}
    <p class="muted small">Restore puts it back. <b>Delete for good</b> (here or in the <a href="#" data-act="bin">recycle bin</a>) frees the space${d.pending ? ` and has its tool delete ${d.pending} conversation${d.pending === 1 ? '' : 's'}` : ''}: that can't be undone.</p>
    <div class="modal-actions"><button class="btn" data-act="cl-undo" data-id="${esc(d.id)}">Restore</button><button class="btn danger" data-act="cl-purge" data-id="${esc(d.id)}" data-conv="${d.kept ? 0 : d.sessions}">Delete for good</button><button class="btn primary" data-act="close-modal">Done</button></div>`);
  await load(true);
  if (d.projectId) select(d.projectId);
  else cleared(state.clean.name);
}

/** The project is gone from the list: leave its page. */
function cleared(name) {
  state.selected = null;
  state.detail = null;
  history.replaceState(null, '', '#');
  document.querySelectorAll('.item').forEach((el) => el.setAttribute('aria-selected', 'false'));
  document.querySelector('.app').classList.remove('has-detail');
  $('#detail').innerHTML = `<div class="wrap"><p class="muted">${esc(name)} was deleted.</p></div>`;
}

async function cleanUndo(id, b) {
  if (b) { b.disabled = true; b.textContent = 'Restoring…'; }
  const r = await api('/api/clean/undo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => null);
  if (!r?.ok) {
    if (b) { b.disabled = false; b.textContent = 'Restore'; }
    return toast(r ? `Could not restore: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  if (state.lastBinned === id) state.lastBinned = null;
  if (state.binOpen) renderBin(); else closeModal();
  toast(d.skipped?.length ? `Restored, except: ${d.skipped.join('; ')}` : 'Restored: everything is back');
  await load(true);
  if (d.projectId && !state.binOpen) select(d.projectId);
}

async function cleanPurge(id, b) {
  // two clicks, no browser dialog: the first one asks
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1';
    const n = Number(b.dataset.conv) || 0;
    b.textContent = n ? `Click again: ${n} conversation${n === 1 ? '' : 's'} gone for good` : 'Click again: this cannot be undone';
    return;
  }
  b.disabled = true;
  b.textContent = 'Deleting…';
  const r = await api('/api/clean/purge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => null);
  if (!r?.ok) {
    b.disabled = false;
    b.dataset.armed = '';
    b.textContent = 'Delete for good';
    return toast(r ? `Not deleted: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  if (state.binOpen) renderBin(); else closeModal();
  toast('Deleted for good');
  load(true);
}

/** One session to the recycle bin, from its row. */
async function deleteSession(p, tool, sid, b) {
  b.disabled = true;
  const r = await api('/api/clean', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, items: [`s:${tool}:${sid}`] }) }).catch(() => null);
  if (!r?.ok) {
    b.disabled = false;
    return toast(r ? `Not deleted: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  state.lastBinned = d.id;
  toast(`Moved to the recycle bin${d.pending ? '; its tool deletes it when you delete it for good' : ''}. u restores it · b opens the bin`);
  await load(true);
  if (d.projectId) select(d.projectId);
  else cleared(p.name);
}

async function deleteMemory(p, name, b) {
  b.disabled = true;
  const r = await api('/api/clean', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, items: [`m:${name}`] }) }).catch(() => null);
  if (!r?.ok) {
    b.disabled = false;
    return toast(r ? `Not deleted: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  state.lastBinned = d.id;
  toast(`${name} moved to the recycle bin. u restores it · b opens the bin`);
  await load(true);
  if (d.projectId) select(d.projectId);
  else cleared(p.name);
}

// ---------- Recycle bin: every clean up and deleted session, until you delete it for good ----------
function showBin() {
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Recycle bin</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p class="muted small">What you delete in AI Recall waits here. <b>Restore</b> puts it back where it was. <b>Delete for good</b> removes it; conversations kept in a tool's own database (Antigravity CLI, OpenCode) are deleted by that tool then. Only that step can't be undone.</p>
    <div id="bin-list"><p class="muted small">Loading…</p></div>`);
  state.binOpen = true;
  renderBin();
}

async function renderBin() {
  const r = await api('/api/bin').catch(() => null);
  const box = $('#bin-list');
  if (!box) return;
  if (!r?.ok) return (box.innerHTML = `<p class="bad-text small">${esc(r ? (await errText(r)) || r.status : 'AI Recall is not running')}</p>`);
  const d = await r.json();
  state.binAll = [...d.items.map((c) => c.id), ...(d.restored ?? [])];
  state.binUnsaved = d.items.reduce((t, c) => t + Math.max(0, c.sessions - (c.saved ?? 0)), 0);
  box.innerHTML = d.items.length ? `
    ${d.items.map((c) => `
      <div class="mv-row bin-row">
        <span><b>${esc(c.shown)}</b> <span class="muted small">${esc(new Date(c.at).toLocaleString())}</span>
          <span class="s-sub">${esc(cleanWhat(c))}${c.pending ? ` · ${c.pending} conversation${c.pending === 1 ? '' : 's'} its tool deletes on Delete for good` : ''}${c.sessions ? ` · ${c.saved >= c.sessions ? 'conversations saved in the archive' : c.saved ? `${c.saved} of ${c.sessions} conversations saved in the archive` : 'conversations not saved anywhere else'}` : ''}</span>
          <span class="s-sub">${esc(trunc((c.labels ?? []).join(' · '), 220))}</span></span>
        <span class="bin-btns"><button class="btn small" data-act="cl-undo" data-id="${esc(c.id)}">Restore</button>${c.sessions > (c.saved ?? 0) ? `<button class="btn small" data-act="bin-save" data-id="${esc(c.id)}" title="Copy its conversations to the archive (a readable .md and the exact files) before you delete it for good">Save conversations</button>` : ''}<button class="btn small danger" data-act="cl-purge" data-id="${esc(c.id)}" data-conv="${Math.max(0, c.sessions - (c.saved ?? 0))}">Delete for good</button></span>
      </div>`).join('')}
    <div class="modal-actions"><span class="muted small">${d.items.length} in the bin</span><button class="btn danger" data-act="bin-empty">Empty recycle bin</button></div>`
    : `<p class="muted small">The recycle bin is empty.</p>${d.restored?.length ? '<div class="modal-actions"><button class="btn small" data-act="bin-empty">Clear restored backups</button></div>' : ''}`;
}

async function emptyBin(b) {
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1';
    b.textContent = state.binUnsaved ? `Click again: ${state.binUnsaved} conversation${state.binUnsaved === 1 ? '' : 's'} gone for good, none of it can be undone` : 'Click again: none of it can be undone';
    return;
  }
  b.disabled = true;
  b.textContent = 'Deleting…';
  const failed = [];
  for (const id of state.binAll ?? []) {
    const r = await api('/api/clean/purge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => null);
    if (!r?.ok) failed.push(r ? (await errText(r)) || String(r.status) : 'AI Recall is not running');
  }
  await renderBin();
  toast(failed.length ? `Some stayed in the bin: ${failed[0]}` : 'Recycle bin emptied');
  load(true);
}

// ---------- Archive: conversations kept outside the AI tools (readable .md + the exact files) ----------
const jpost = (url, body) => api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);

function showArchive() {
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Archive</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p class="muted small">Conversations kept outside the AI tools: by <b>Archive conversations…</b> (in a project's ⋯ menu), <b>Keep a copy</b> when deleting, or <b>Save conversations</b> in the <a href="#" data-act="bin">recycle bin</a>. Each has a readable copy (text that looks like a key, token or password hidden) and the exact files: <b>Put back</b> copies them into the tool again, so you can resume.</p>
    <div id="ar-list"><p class="muted small">Loading…</p></div>`);
  renderArchive();
}

async function renderArchive() {
  const r = await api('/api/archive').catch(() => null);
  const box = $('#ar-list');
  if (!box) return;
  if (!r?.ok) return (box.innerHTML = `<p class="bad-text small">${esc(r ? (await errText(r)) || r.status : 'AI Recall is not running')}</p>`);
  const d = await r.json();
  state.archiveDir = d.dir;
  const when = (x) => (x.end || x.start ? new Date(x.end ?? x.start).toLocaleDateString() : '');
  const how = { archive: 'archived', copy: 'copy kept when deleting', bin: 'saved from the recycle bin' };
  box.innerHTML = `
    <div class="ar-folder"><span class="muted small">Folder</span> <input id="ar-dir" class="mono" value="${esc(d.dir)}" spellcheck="false" aria-label="Archive folder">
      <button class="btn small" data-act="ar-folder">Use this folder</button>${d.isDefault ? '' : '<button class="btn small" data-act="ar-folder" data-reset="1">Default</button>'}</div>
    <p class="muted small">New archives go there; ones already archived stay where they are. A synced or backup folder works too.</p>
    ${d.warning ? `<p class="small warn-text">${esc(d.warning)}</p>` : ''}
    ${d.items.length ? d.items.map((x) => `
      <div class="mv-row bin-row">
        <span><span class="cl-line"><span class="badge ${esc(x.tool)}">${esc(TOOL_LABEL[x.tool] ?? x.tool)}</span> <b>${esc(trunc(x.title ?? x.id, 80))}</b> <span class="muted small">${esc([when(x), bytes(x.bytes)].filter(Boolean).join(' · '))}</span></span>
          <span class="s-sub mono">${esc(x.shown)}</span>
          <span class="s-sub">${esc(how[x.how] ?? '')} ${esc(new Date(x.archivedAt).toLocaleString())}${x.inTool ? ` · also in ${esc(TOOL_LABEL[x.tool] ?? x.tool)}` : ''}</span></span>
        <span class="bin-btns"><button class="btn small" data-act="ar-read" data-dir="${esc(x.dir)}">Read</button><button class="btn small" data-act="ar-reveal" data-dir="${esc(x.dir)}" title="Show its folder">Folder</button>${x.inTool ? '' : `<button class="btn small" data-act="ar-restore" data-dir="${esc(x.dir)}" title="Copy it back into ${esc(TOOL_LABEL[x.tool] ?? x.tool)}, so you can resume it again">Put back</button>`}<button class="btn small danger" data-act="ar-delete" data-dir="${esc(x.dir)}">Delete</button></span>
      </div>`).join('') + `<p class="muted small">${d.items.length} archived</p>` : '<p class="muted small">Nothing archived yet.</p>'}`;
}

async function archiveFolder(dir) {
  const r = await jpost('/api/archive/folder', { dir });
  if (!r?.ok) return toast(r ? `Folder not changed: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  const d = await r.json();
  state.archiveDir = d.dir;
  toast(d.warning ? 'Archive folder set. Read the warning under it.' : `New archives go to ${d.dir}`);
  renderArchive();
}

async function readArchived(dir) {
  const r = await jpost('/api/archive/read', { dir });
  if (!r?.ok) return toast(r ? `Can't read it: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  const d = await r.json();
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Archived conversation</h2><span><button class="btn small" data-act="archive-open">Archive</button> <button class="btn small" data-act="close-modal">Close</button></span></header>
    <div class="card md ar-md">${md(d.markdown)}</div>`);
}

async function archiveRestore(dir, b) {
  if (b) b.disabled = true;
  const r = await jpost('/api/archive/restore', { dir });
  if (b) b.disabled = false;
  if (!r?.ok) return toast(r ? `Not put back: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  const d = await r.json();
  toast(d.kept ? `Put back ${d.restored} file${d.restored === 1 ? '' : 's'}; kept the archive copy: ${d.skipped.join('; ')}` : 'Put back: you can resume it again');
  if ($('#ar-list')) renderArchive();
  await load(true);
}

async function archiveDelete(dir, b) {
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1';
    b.textContent = 'Click again: the archived copy is gone for good';
    return;
  }
  b.disabled = true;
  const r = await jpost('/api/archive/delete', { dir });
  if (!r?.ok) {
    b.disabled = false;
    b.dataset.armed = '';
    b.textContent = 'Delete';
    return toast(r ? `Not deleted: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  toast('Archived copy deleted');
  renderArchive();
  load(true);
}

async function binSave(id, b) {
  b.disabled = true;
  b.textContent = 'Saving…';
  const r = await jpost('/api/archive/from-bin', { id });
  if (!r?.ok) {
    b.disabled = false;
    b.textContent = 'Save conversations';
    return toast(r ? `Not saved: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  toast(`Saved ${d.count} conversation${d.count === 1 ? '' : 's'} to the archive (${d.archive})${d.skipped?.length ? `; not saved: ${d.skipped.join('; ')}` : ''}`);
  renderBin();
}

/** Archive conversations…: pick a project's conversations to take out of their tools into the archive. */
async function showArchiveSessions(p) {
  state.arch = { id: p.id, name: p.name, plan: null };
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Archive conversations of ${esc(p.name)}</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p class="muted small">Each conversation you pick leaves its tool (so its resume list is shorter) and goes to the archive (<code>${esc(state.archiveDir)}</code>): a readable .md and the exact files. AI Recall keeps listing it as archived, with its numbers; <b>Put back</b> makes it resumable again. Antigravity CLI conversations are only copied (agy keeps its own).</p>
    <div id="ar-plan"><p class="muted small">Checking…</p></div>`);
  const r = await jpost('/api/clean/plan', { id: p.id });
  if (!r?.ok) return ($('#ar-plan').innerHTML = `<p class="bad-text small">${esc(r ? (await errText(r)) || r.status : 'AI Recall is not running')}</p>`);
  const d = await r.json();
  const xs = d.plan.items.filter((x) => x.group === 'session' && x.shown.length);
  state.arch.plan = xs;
  const when = (x) => (x.end || x.start ? new Date(x.end ?? x.start).toLocaleDateString() : '');
  $('#ar-plan').innerHTML = xs.length ? `
    <h3 class="section-title">Conversations <span class="muted">${xs.length}</span>${xs.length > 1 ? ' <button class="btn small" data-act="ar-all">All / none</button>' : ''}</h3>
    <div class="mv-sec">${xs.map((x) => `
      <label class="mv-row"><input type="checkbox" class="ar-i" value="${esc(x.key)}" ${x.blocked ? 'disabled' : 'checked'}>
        <span><span class="cl-line"><span class="badge ${esc(x.tool)}">${esc(TOOL_LABEL[x.tool] ?? x.tool)}</span> <b>${esc(trunc(x.label, 90))}</b> <span class="muted small">${esc([when(x), x.bytes ? bytes(x.bytes) : ''].filter(Boolean).join(' · '))}</span>${x.blocked ? ` <span class="tag t-remove">${esc(x.blocked)}</span>` : ''}</span></span></label>`).join('')}</div>
    <div class="modal-actions"><span id="ar-count" class="muted small"></span><button class="btn primary" data-act="ar-go">Archive</button></div>`
    : '<p class="muted small">No conversations here that AI Recall can archive (the tool already deleted them, or keeps them in its own database).</p>';
  archiveCount();
}

function archiveCount() {
  const on = [...document.querySelectorAll('.ar-i:checked')];
  const c = $('#ar-count');
  if (!c) return;
  const size = on.reduce((t, x) => t + (state.arch?.plan?.find((i) => i.key === x.value)?.bytes ?? 0), 0);
  c.textContent = on.length ? `${on.length} conversation${on.length === 1 ? '' : 's'} (${bytes(size)})` : 'Nothing selected';
  $('[data-act="ar-go"]').disabled = !on.length;
}

async function archiveGo(b) {
  const items = [...document.querySelectorAll('.ar-i:checked')].map((x) => x.value);
  if (!items.length || !state.arch) return;
  b.disabled = true;
  b.textContent = 'Archiving…';
  const r = await jpost('/api/archive', { id: state.arch.id, items });
  if (!r?.ok) {
    b.disabled = false;
    b.textContent = 'Archive';
    return toast(r ? `Nothing archived: ${(await errText(r)) || r.status}` : 'AI Recall is not running');
  }
  const d = await r.json();
  closeModal();
  toast(`Archived ${d.count} conversation${d.count === 1 ? '' : 's'} to ${d.archive}${d.skipped?.length ? `; left alone: ${d.skipped.join('; ')}` : ''}. a opens the archive`);
  await load(true);
  if (d.projectId) select(d.projectId);
}

// ---------- Summarize: an AI tool reads `airecall history` for a date range ----------
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
/** Date presets; Q1..Q4 are the latest such quarter that has started (Q4 in February = last year's). */
function presets() {
  const n = new Date(), Y = n.getFullYear(), M = n.getMonth(), cq = Math.floor(M / 3);
  const qs = [0, 1, 2, 3].map((q) => [`q${q + 1}`, `Q${q + 1} ${q > cq ? Y - 1 : Y}`]);
  return [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['lastweek', 'Last week'], ['7d', 'Last 7 days'],
    ['month', 'This month'], ['lastmonth', 'Last month'], ['3m', 'Last 3 months'], ...qs, ['year', 'This year']];
}
function presetRange(k) {
  const n = new Date(), Y = n.getFullYear(), M = n.getMonth(), D = n.getDate(), mon = (n.getDay() + 6) % 7, cq = Math.floor(M / 3);
  const d = (y, m, dd) => ymd(new Date(y, m, dd));
  const today = d(Y, M, D);
  const q = /^q([1-4])$/.exec(k);
  if (q) {
    const i = Number(q[1]) - 1, y = i > cq ? Y - 1 : Y, end = d(y, 3 * i + 3, 0);
    return [d(y, 3 * i, 1), end > today ? today : end];
  }
  // 3 months back, clamped to the month's last day (Mar 31 → Dec 31, May 31 → Feb 28), then the day after
  const back = new Date(Y, M - 3, Math.min(D, new Date(Y, M - 2, 0).getDate()) + 1);
  return {
    today: [today, today],
    yesterday: [d(Y, M, D - 1), d(Y, M, D - 1)],
    week: [d(Y, M, D - mon), today],
    lastweek: [d(Y, M, D - mon - 7), d(Y, M, D - mon - 1)],
    '7d': [d(Y, M, D - 6), today],
    month: [d(Y, M, 1), today],
    lastmonth: [d(Y, M - 1, 1), d(Y, M, 0)],
    '3m': [ymd(back), today],
    year: [d(Y, 0, 1), today],
  }[k];
}

function showSummary() {
  if (state.output) return;
  const { ready, missing } = startTools();
  const tools = [...ready].sort((a, b) => b.canPrompt - a.canPrompt || a.label.localeCompare(b.label));
  const pick = tools.find((t) => t.canPrompt) ?? tools[0];
  const [from, to] = presetRange('7d');
  openModal(`
    <header class="modal-head"><h2 id="modal-title">Summarize your work</h2><button class="btn small" data-act="close-modal">Close</button></header>
    <p class="small">Pick the days and a tool. AI Recall opens the tool in a new terminal window and asks it to read your history for those days with <code>airecall history</code>, then write a report per project. The history goes to that tool's model, like anything you type into it.</p>
    <div class="sum-presets">${presets().map(([k, l]) => `<button class="chip" data-act="sum-preset" data-k="${k}" aria-pressed="${k === '7d'}">${l}</button>`).join('')}</div>
    <div class="sum-dates">
      <label class="field">From <input id="sum-from" type="date" value="${from}" max="${ymd(new Date())}"></label>
      <label class="field">To <input id="sum-to" type="date" value="${to}" max="${ymd(new Date())}"></label>
    </div>
    <div id="sum-info" class="sum-info muted small">Loading…</div>
    <label class="field">Tool <select id="sum-tool">${tools.map((t) => `<option value="${esc(t.id)}" ${t === pick ? 'selected' : ''}>${esc(t.label)}${t.canPrompt ? '' : ' (paste the prompt)'}</option>`).join('') || '<option value="" disabled selected>No AI coding CLI found on PATH</option>'}</select></label>
    ${missingTools(missing)}
    <div class="modal-actions">
      <button class="btn" data-act="sum-copy" data-what="markdown" title="The same markdown the tool reads, to paste anywhere">Copy history</button>
      <button class="btn" data-act="sum-copy" data-what="prompt" title="Paste into an agent that is already running">Copy prompt</button>
      <button class="btn primary" data-act="sum-go">New window</button>
    </div>
    <div class="ask">
      <label class="field">Or ask anything about your AI coding history
        <div class="row"><input id="ask-q" type="text" maxlength="4000" placeholder="Which project took most of my time in Q3? What broke most often last month?" autocomplete="off"><button class="btn" data-act="ask-go">Ask</button></div>
      </label>
    </div>
    <p class="muted small">Any agent can do this on its own: tell it to run <code>airecall history --from YYYY-MM-DD --to YYYY-MM-DD</code> and <code>airecall search &lt;words&gt; --from … --to …</code>. In a terminal: <code>airecall summarize last-quarter</code> (or <code>q3</code>, <code>3m</code>, <code>this-year</code>…).</p>`);
  loadSummary();
}

let sumSeq = 0;
async function loadSummary() {
  const from = $('#sum-from')?.value, to = $('#sum-to')?.value;
  if (!from || !to) return;
  const seq = ++sumSeq;
  state.summary = undefined;
  const r = await api(`/api/history?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`).catch(() => null);
  if (seq !== sumSeq || !$('#sum-info')) return;
  if (!r?.ok) {
    $('#sum-info').textContent = r ? (await errText(r)) || 'Bad dates' : 'Could not reach the airecall server';
    return;
  }
  const h = await r.json();
  state.summary = h;
  const t = h.totals;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  $('#sum-info').innerHTML = !t.projects
    ? 'Nothing in this range.'
    : `<b>${[plural(t.projects, 'project'), plural(t.sessions, 'session'), t.requests ? plural(t.requests, 'request') : '', `active on ${plural(t.days, 'day')}`, t.costUSD > 0 ? '≈ ' + usd(t.costUSD) : ''].filter(Boolean).join(' · ')}</b>
       <ul class="sum-days">${h.byDay.map((d) => `<li><span class="mono">${esc(new Date(d.day + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }))}</span> ${d.projects.map((p) => `${esc(p.name)}${p.requests ? ` <span class="muted">(${p.requests})</span>` : ''}`).join(', ')}</li>`).join('')}</ul>`;
}

/** The server answers errors in plain text ("bad session", "not in pick mode"). */
async function errText(r) {
  try { return (await r.text()).slice(0, 200); } catch { return ''; }
}

/** The airecall that opened this page has exited: say so instead of failing click by click. */
function pickerGone() {
  if (!state.pick) return toast('Could not reach the airecall server. Is it still running?');
  if (state.finished) return;
  state.finished = true;
  clearInterval(state.pingTimer);
  document.body.innerHTML = '<div class="done"><h2>This picker has stopped</h2><p>The <code>airecall</code> that opened this page has finished: a project was already chosen, it was closed, or this tab sat asleep in the background for a few minutes.</p><p>Run <code>airecall</code> again in your terminal.</p></div>';
}

async function launch(body, label) {
  if (state.launching) return;
  state.launching = true;
  const r = await api('/api/launch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  state.launching = false;
  if (!r) return pickerGone();
  if (!r.ok) {
    const msg = await errText(r);
    if (/needs the picker/.test(msg) && state.pick) return pickerGone();
    return toast(msg || 'Could not start');
  }
  const res = await r.json();
  closeModal();
  if (state.output || body.where === 'here') {
    state.finished = true;
    clearInterval(state.pingTimer);
    document.body.innerHTML = `<div class="done"><div class="check">✓</div><h2>${state.output ? pickLabel() : esc(label)}</h2><p>Back to your terminal. The airecall server has stopped — you can close this tab.</p></div>`;
    setTimeout(() => window.close(), 400);
  } else if (res.note) toast(res.note);
  else if (res.prompted) toast(`Opening ${label} in a new window…`);
  else if ((body.action === 'summary' || body.action === 'ask') && res.prompt) {
    try { await navigator.clipboard.writeText(res.prompt); toast(`Opening ${label}: paste the prompt (copied)`); }
    catch { toast(`Opening ${label}: paste this: ${res.prompt}`); }
  } else toast(`Opening ${label}: ask it to read .airecall/HANDOFF.md`);
}

async function initPick() {
  try {
    const cfg = await (await api('/api/config')).json();
    state.pick = !!cfg.pick;
    state.output = cfg.output;
    state.platform = cfg.platform;
    state.cleanable = Array.isArray(cfg.cleanable) ? cfg.cleanable : [];
    state.archiveDir = typeof cfg.archiveDir === 'string' ? cfg.archiveDir : '~/.airecall/archive';
    if (typeof cfg.version === 'string') {
      $('#ver').textContent = 'v' + cfg.version;
      document.title = `AI Recall v${cfg.version}`;
    }
    if (Array.isArray(cfg.tools)) applyCatalog(cfg.tools);
    applyTerminal(cfg);
  } catch {}
  if (!state.pick) return;
  document.body.classList.add('pick-mode');
  if (state.output) {
    $('#summary-btn').hidden = true;
    $('#new-btn').title = state.output === 'path' ? 'Choose a folder and print its path' : 'Print a new session command for any folder';
  }
  $('.sidebar').insertAdjacentHTML('afterbegin', `<div class="pick-banner"><span>Choose a project → <b>${pickLabel()}</b> (or press Enter).</span><button type="button" class="pick-close" title="Cancel and stop the airecall server">Close</button></div>`);
  $('.pick-close').addEventListener('click', closePick);
  // Heartbeat: lets the server notice a closed tab. Ping again as soon as a
  // throttled background tab becomes visible.
  // Two failed pings in a row = the server is gone (a sleeping tab wakes up to a stopped picker).
  let misses = 0;
  const ping = () => {
    if (state.finished) return;
    api('/api/ping', { method: 'POST', body: '{}' })
      .then(() => (misses = 0))
      .catch(() => { if (++misses >= 2) pickerGone(); });
  };
  state.pingTimer = setInterval(ping, 3000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ping(); });
}

async function closePick() {
  const r = await api('/api/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
  if (!r) return pickerGone();
  if (!r.ok) return toast(`Could not close: ${(await errText(r)) || 'error ' + r.status}`);
  state.finished = true;
  clearInterval(state.pingTimer);
  document.body.innerHTML = `<div class="done"><h2>Closed</h2><p>No project chosen. The airecall server has stopped — you can close this tab.</p></div>`;
  setTimeout(() => window.close(), 400); // works only if the browser allows it
}

async function choose(p, sessionId) {
  const r = await api('/api/choose', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, sessionId }) }).catch(() => null);
  if (!r) return pickerGone();
  if (!r.ok) {
    const msg = await errText(r);
    if (/not in pick mode/.test(msg)) return pickerGone();
    return toast(`Could not resume: ${msg || 'error ' + r.status}`);
  }
  state.finished = true;
  clearInterval(state.pingTimer);
  document.body.innerHTML = `<div class="done"><div class="check">✓</div><h2>${esc(p.name)}</h2><p class="muted mono">${esc(p.display)}</p><p>Back to your terminal. The airecall server has stopped — you can close this tab.</p></div>`;
  setTimeout(() => window.close(), 400); // works only if the browser allows it
}

initPick().then(load).then(() => {
  api('/api/health?days=7').then((r) => (r.ok ? r.json() : null)).then((h) => {
    if (h?.alerts?.length) { $('#health-btn').classList.add('has-alert'); $('#health-btn').title = `${h.alerts.length} alert${h.alerts.length === 1 ? '' : 's'}: ${h.alerts[0].text}`; }
  }).catch(() => {});
  const q = new URLSearchParams(location.search).get('q');
  if (q) { $('#q').value = q; onQuery(q); }
});

// modal actions (outside #detail)
$('#new-btn').addEventListener('click', showNewProject);
$('#more-btn').addEventListener('click', showMore);
$('#summary-btn').addEventListener('click', showSummary);
$('#modal').addEventListener('change', (e) => {
  if (e.target.matches('#mv-folder')) {
    // moving the folder takes everything with it
    if (e.target.checked) document.querySelectorAll('.mv-s:not(:disabled), .mv-m:not(:disabled)').forEach((x) => (x.checked = true));
    return moveCount();
  }
  if (e.target.matches('.mv-s, .mv-m')) return moveCount();
  if (e.target.matches('.cl-i')) {
    cleanLink(e.target);
    return cleanCount();
  }
  if (e.target.matches('#cl-keep')) return cleanCount();
  if (e.target.matches('.ar-i')) return archiveCount();
  if (e.target.matches('#ho-tool, .ho-inc')) return handoffUpdate();
  if (e.target.matches('#sum-from, #sum-to')) {
    document.querySelectorAll('[data-act="sum-preset"]').forEach((c) => c.setAttribute('aria-pressed', 'false'));
    loadSummary();
  }
});
$('#modal').addEventListener('click', async (e) => {
  if (e.target === $('#modal')) return closeModal();
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  switch (b.dataset.act) {
    case 'close-modal':
      return closeModal();
    case 'mv-plan':
      return movePlan();
    case 'mv-suggest':
      $('#mv-to').value = b.dataset.path;
      return movePlan();
    case 'cl-go':
      return cleanGo(b);
    case 'cl-tool':
      return cleanForTool(b.dataset.tool);
    case 'bin':
      e.preventDefault();
      return showBin();
    case 'bin-empty':
      return emptyBin(b);
    case 'bin-save':
      return binSave(b.dataset.id, b);
    case 'archive-open':
      e.preventDefault();
      return showArchive();
    case 'ar-read':
      return readArchived(b.dataset.dir);
    case 'ar-restore':
      return archiveRestore(b.dataset.dir, b);
    case 'ar-delete':
      return archiveDelete(b.dataset.dir, b);
    case 'ar-reveal':
      return api('/api/archive/reveal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dir: b.dataset.dir }) }).catch(() => null);
    case 'ar-folder':
      return archiveFolder(b.dataset.reset === '1' ? null : $('#ar-dir').value);
    case 'ar-go':
      return archiveGo(b);
    case 'ar-all': {
      const boxes = [...document.querySelectorAll('.ar-i:not(:disabled)')];
      const on = !boxes.every((x) => x.checked);
      boxes.forEach((x) => (x.checked = on));
      return archiveCount();
    }
    case 'cl-undo':
      return cleanUndo(b.dataset.id, b);
    case 'cl-purge':
      return cleanPurge(b.dataset.id, b);
    case 'cl-all': {
      const boxes = [...document.querySelectorAll(`.cl-i[data-group="${b.dataset.group}"]:not(:disabled)`)];
      const on = !boxes.every((x) => x.checked);
      boxes.forEach((x) => { x.checked = on; cleanLink(x); });
      return cleanCount();
    }
    case 'mv-go':
      return moveGo(b);
    case 'mv-undo':
      return moveUndo(b.dataset.id, b);
    case 'mv-all': {
      const boxes = [...document.querySelectorAll(`.${b.dataset.cls}:not(:disabled)`)];
      const on = !boxes.every((x) => x.checked);
      boxes.forEach((x) => (x.checked = on));
      return moveCount();
    }
    case 'skill-remove-go':
      closeModal();
      return skillChange('/api/skills/remove', { id: b.dataset.id });
    case 'skill-uninstall-go':
      closeModal();
      return skillChange('/api/skills/plugin', { plugin: b.dataset.plugin, action: 'uninstall' });
    case 'copy':
      return copy(b.dataset.text);
    case 'np-browse': {
      const label = b.textContent;
      b.disabled = true;
      b.textContent = 'Waiting…';
      toast(`Folder dialog opened: if you don't see it, look behind this window or in the ${state.platform === 'darwin' ? 'Dock' : 'taskbar'}`);
      const r = await api('/api/pick-folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
      b.disabled = false;
      b.textContent = label;
      if (!r) return pickerGone();
      if (!r.ok) return toast(`Folder dialog failed: ${(await errText(r)) || r.status}. Type or paste the path`);
      const d = await r.json();
      if (d.path) { $(b.dataset.target || '#np-path').value = d.path; $('#toast').classList.remove('show'); if (b.dataset.target === '#mv-to') movePlan(); }
      else if (d.unsupported) toast('No folder dialog on this system: type or paste the path');
      else toast('No folder chosen');
      return;
    }
    case 'np-go': {
      const pathVal = $('#np-path').value.trim();
      if (!pathVal) return toast('Choose a folder first');
      const tool = $('#np-tool')?.value;
      return launch({ action: 'new', path: pathVal, tool, where: b.dataset.where }, TOOL_LABEL[tool] ?? tool);
    }
    case 'sum-preset': {
      const [from, to] = presetRange(b.dataset.k);
      $('#sum-from').value = from;
      $('#sum-to').value = to;
      document.querySelectorAll('[data-act="sum-preset"]').forEach((c) => c.setAttribute('aria-pressed', String(c === b)));
      return loadSummary();
    }
    case 'sum-copy': {
      const h = state.summary;
      if (!h) return toast('Still loading…');
      return copy(b.dataset.what === 'prompt' ? h.prompt : h.markdown);
    }
    case 'ask-go': {
      const q = $('#ask-q').value.trim();
      if (!q) return toast('Type a question first');
      const tool = $('#sum-tool').value;
      return launch({ action: 'ask', question: q, tool, where: 'window' }, TOOL_LABEL[tool] ?? tool);
    }
    case 'sum-go': {
      const tool = $('#sum-tool').value;
      return launch({ action: 'summary', from: $('#sum-from').value, to: $('#sum-to').value, tool, where: 'window' }, TOOL_LABEL[tool] ?? tool);
    }
    case 'ho-go': {
      const ho = state.ho;
      const tool = $('#ho-tool')?.value;
      if (!ho || !tool) return;
      const where = $('#ho-where')?.value || ho.where || 'window';
      if (b.dataset.mode === 'new') return launch({ action: 'new', id: ho.p.id, tool, where }, TOOL_LABEL[tool] ?? tool);
      const include = { session: false, prompts: false, plans: false, memory: false, others: false, instructions: false };
      for (const x of document.querySelectorAll('.ho-inc')) include[x.dataset.key] = x.checked;
      const sessionId = include.session ? ($('#ho-session')?.value || ho.p.sessions[0]?.id) : undefined;
      return launch({ action: 'handoff', id: ho.p.id, sessionId, tool, where, include }, TOOL_LABEL[tool] ?? tool);
    }
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });
