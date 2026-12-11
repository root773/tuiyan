import { buildKBXlsx, buildDocx, downloadBlob, stamp } from './docgen.js';

const $ = (id) => document.getElementById(id);

const state = {
  clientId: null,
  sessionId: null,
  user: null,
  memories: [],
  sessions: [],
  streaming: false,
  abort: null,
  searchMode: 'auto',
  deep: false,
  lastUserText: '',
  kb: null,
  syncQueue: Promise.resolve(),
};

/* ---------------- 身份 ---------------- */

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'c-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function loadClientId() {
  try {
    let id = localStorage.getItem('tuiyan_cid');
    if (!id) {
      id = uid();
      localStorage.setItem('tuiyan_cid', id);
    }
    return id;
  } catch {
    return uid();
  }
}

/* ---------------- 工具 ---------------- */

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2000);
}

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** 轻量 markdown —— 先转义再替换，杜绝注入 */
function md(src) {
  let s = esc(src);
  const blocks = [];
  s = s.replace(/```([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre><code>${code.trim()}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });

  s = s.replace(/^###\s+(.+)$/gm, '<h4>$1</h4>');
  s = s.replace(/^##\s+(.+)$/gm, '<h3>$1</h3>');
  s = s.replace(/^&gt;\s?(.+)$/gm, '<blockquote>$1</blockquote>');
  s = s.replace(/^---+$/gm, '<hr>');

  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  // 列表
  s = s.replace(/(?:^|\n)((?:[-*]\s+.+(?:\n|$))+)/g, (m, block) => {
    const items = block
      .trim()
      .split('\n')
      .map((l) => `<li>${l.replace(/^[-*]\s+/, '')}</li>`)
      .join('');
    return `\n<ul>${items}</ul>`;
  });
  s = s.replace(/(?:^|\n)((?:\d+\.\s+.+(?:\n|$))+)/g, (m, block) => {
    const items = block
      .trim()
      .split('\n')
      .map((l) => `<li>${l.replace(/^\d+\.\s+/, '')}</li>`)
      .join('');
    return `\n<ol>${items}</ol>`;
  });

  s = s
    .split(/\n{2,}/)
    .map((p) => {
      const t = p.trim();
      if (!t) return '';
      if (/^<(h3|h4|ul|ol|blockquote|hr|pre)/.test(t) || /^\u0000\d+\u0000$/.test(t)) return t;
      return `<p>${t.replace(/\n/g, '<br>')}</p>`;
    })
    .join('');

  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
  return s;
}

/* ---------------- 渲染 ---------------- */

const chat = $('chat');

function atBottom() {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;
}

function scrollToBottom(force = false) {
  if (force || atBottom()) {
    requestAnimationFrame(() => {
      chat.scrollTop = chat.scrollHeight;
    });
  }
}

function addUser(text) {
  const el = document.createElement('div');
  el.className = 'msg user';
  el.innerHTML = `<div class="bubble-user">${esc(text)}</div>`;
  chat.appendChild(el);
  scrollToBottom(true);
  return el;
}

function addAI() {
  const el = document.createElement('div');
  el.className = 'msg';
  el.innerHTML = `<div class="bubble-ai"><div class="thinking"><i></i><i></i><i></i></div></div>`;
  chat.appendChild(el);
  scrollToBottom(true);
  return el;
}

function sourcesHtml(list) {
  if (!list?.length) return '';
  const items = list
    .map(
      (s) =>
        `<a class="source-item" href="${esc(s.link || '#')}" target="_blank" rel="noopener noreferrer">
          <div class="source-title">${esc(s.title || '未命名来源')}</div>
          <div class="source-meta">${esc([s.media, s.date].filter(Boolean).join(' · ') || '网页')}</div>
        </a>`
    )
    .join('');
  return `<details class="sources"><summary>${list.length} 条来源</summary>${items}</details>`;
}

/** AI 回复下方的操作条：导出这条回答为 Word */
function actionsHtml(text) {
  if (!text || !text.trim()) return '';
  return `<div class="msg-actions"><button type="button" class="msg-act" data-act="word" title="导出为 Word">导出 Word</button></div>`;
}

/** 给渲染好的 AI 气泡绑定导出按钮（传原始 markdown 文本） */
function bindExport(el, getText) {
  el.querySelectorAll('[data-act="word"]').forEach((btn) => {
    btn.onclick = () => {
      const text = typeof getText === 'function' ? getText() : getText;
      if (!text) return toast('这条没有可导出的内容');
      downloadBlob(buildDocx(text, '推演 · 对话记录'), `推演回答-${stamp()}.docx`);
      toast('Word 已生成');
    };
  });
}

function renderWelcome() {
  const p = state.user?.profile || {};
  const proj = Array.isArray(p.projects) ? p.projects[0] : null;
  const lastMem = state.memories[0];

  let recalled = '';
  if (proj && (proj.name || proj.hypothesis)) {
    const parts = [];
    if (proj.name) parts.push(`上次在推「${proj.name}」`);
    if (proj.hypothesis) parts.push(`核心假设是：${proj.hypothesis}`);
    if (proj.verdict) parts.push(`你当时的判断：${proj.verdict}`);
    let line = parts.join('，');
    if (!/[。！？.!?]$/.test(line)) line += '。';
    recalled = `<div class="recalled"><b>它记得你。</b>${esc(
      line
    )}<div class="recalled-ask">要接着往下挖，还是换个角度？</div></div>`;
  } else if (lastMem) {
    recalled = `<div class="recalled"><b>它记得你。</b>上次聊到：${esc(
      lastMem.content
    )}<div class="recalled-ask">要接着往下挖，还是换个角度？</div></div>`;
  }

  chat.innerHTML = `
    <div class="welcome">
      <h1>把想法放上来，<br>我们把它<em>拆开</em>看。</h1>
      <p>不聊概念，只问三件事。</p>
      ${recalled}
      <div class="lens">
        <div class="lens-row">
          <span class="idx">01</span>
          <div class="lens-body"><b>需求</b><span>它替掉的，是不是一个不满足就会持续疼的需求</span></div>
        </div>
        <div class="lens-row">
          <span class="idx">02</span>
          <div class="lens-body"><b>情绪</b><span>用户在用的那一刻，会不会产生一个说得出的情绪</span></div>
        </div>
        <div class="lens-row">
          <span class="idx">03</span>
          <div class="lens-body"><b>特质</b><span>有没有一句话能讲清的可感知进步，以及它的代价</span></div>
        </div>
      </div>
    </div>`;
}

const CHIPS = [
  '帮我看看这想法成不成立',
  '这个功能用户会付钱吗',
  '找出它的致命代价',
  '这行最近有什么新动向',
];

function renderChips() {
  $('chips').innerHTML = CHIPS.map((c) => `<button class="chip" type="button">${esc(c)}</button>`).join('');
  $('chips').querySelectorAll('.chip').forEach((b) => {
    b.addEventListener('click', () => {
      $('input').value = b.textContent;
      autoGrow();
      $('input').focus();
      $('sendBtn').disabled = false;
    });
  });
}

function setMemState() {
  const n = state.memories.length;
  const code = state.user?.code || '';
  $('memState').textContent = n ? `记得你 · ${n} 条记忆 · ${code}` : `初次见面 · ${code}`;
}

const MEM_KIND = {
  project: '项目',
  decision: '判断',
  insight: '洞察',
  question: '待验证',
  note: '笔记',
};

function renderDrawer() {
  $('memCode').textContent = state.user?.code || '—';

  const ml = $('memoryList');
  if (!state.memories.length) {
    ml.innerHTML = `<div class="empty">还没有记忆。聊完一轮，它就会开始记。</div>`;
  } else {
    ml.innerHTML = state.memories
      .slice(0, 30)
      .map(
        (m) => `<div class="mem-item">
          <span class="mem-kind">${esc(MEM_KIND[m.kind] || m.kind || '笔记')}</span>
          <span class="mem-title">${esc(m.title || '')}</span>
          <div class="mem-body">${esc(m.content || '')}</div>
        </div>`
      )
      .join('');
  }

  const sl = $('sessionList');
  if (!state.sessions.length) {
    sl.innerHTML = `<div class="empty">还没有推演记录。</div>`;
  } else {
    sl.innerHTML = state.sessions
      .map((s) => {
        const d = new Date(s.updated_at || Date.now());
        const label = `${d.getMonth() + 1}/${d.getDate()}`;
        return `<div class="sess-item" data-id="${esc(s.id)}">
          <span>${esc(s.title || '未命名')}</span>
          <span class="sess-date">${label}</span>
        </div>`;
      })
      .join('');
    sl.querySelectorAll('.sess-item').forEach((el) => {
      el.addEventListener('click', () => openSession(el.dataset.id));
    });
  }

  renderKB();

  $('modelName').textContent = state.deep ? state.models?.deep || '—' : state.models?.chat || '—';
  $('storageName').textContent =
    { file: '本地文件', supabase: 'Supabase', memory: '内存（重启即失）' }[state.storage] ||
    state.storage ||
    '—';
}

function renderKB() {
  const kb = state.kb;
  const summary = $('kbSummary');
  const list = $('kbAddedList');
  if (!kb || !kb.stats) {
    summary.textContent = '加载中…';
    return;
  }
  const s = kb.stats;
  const base = s.baseStats || {};
  const addedN = (kb.extra?.needs?.length || 0) + (kb.extra?.emotions?.length || 0) + (kb.extra?.traits?.length || 0);
  summary.innerHTML = `需求 <b>${s.needs}</b> · 情绪 <b>${s.emotions}</b> · 特质 <b>${s.traits}</b><br>` +
    `<span class="kb-note">${addedN ? `其中 ${addedN} 条是它自己补的` : `原始库：${base.needs || '—'}/${base.emotions || '—'}/${base.traits || '—'}，聊着聊着会长大`}</span>`;

  if (!addedN) {
    list.innerHTML = '';
    return;
  }
  const groups = [
    ['需求', kb.extra.needs || []],
    ['情绪', kb.extra.emotions || []],
    ['特质', kb.extra.traits || []],
  ];
  list.innerHTML = groups
    .filter(([, arr]) => arr.length)
    .map(([label, arr]) =>
      `<div class="kb-group"><span class="kb-kind">${label} +${arr.length}</span>` +
      arr.map((x) => `<span class="kb-chip">${esc(x.name)}</span>`).join('') +
      `</div>`
    )
    .join('');
}

/* ---------------- 会话 ---------------- */

async function openSession(id) {
  if (state.streaming) return toast('等这轮说完');
  closeDrawer();
  try {
    const res = await fetch(`/api/session/${id}?cid=${encodeURIComponent(state.clientId)}`);
    if (!res.ok) throw new Error('not found');
    const data = await res.json();
    state.sessionId = id;
    chat.innerHTML = '';
    for (const m of data.messages) {
      if (m.role === 'user') {
        addUser(m.content);
      } else {
        const el = document.createElement('div');
        el.className = 'msg';
      el.innerHTML = `<div class="bubble-ai">${md(m.content)}${sourcesHtml(m.sources)}${actionsHtml(m.content)}</div>`;
      bindExport(el, m.content);
      chat.appendChild(el);
      }
    }
    scrollToBottom(true);
    $('chips').style.display = 'none';
  } catch {
    toast('这条会话打不开了');
  }
}

function newSession() {
  if (state.streaming) return toast('等这轮说完');
  state.sessionId = null;
  renderWelcome();
  renderChips();
  $('chips').style.display = '';
  $('input').value = '';
  autoGrow();
  scrollToBottom(true);
}

/* ---------------- 发送 ---------------- */

async function send(text) {
  if (!text.trim() || state.streaming) return;

  state.streaming = true;
  state.lastUserText = text;
  setStreamingUI(true);

  if (chat.querySelector('.welcome')) chat.innerHTML = '';
  $('chips').style.display = 'none';

  addUser(text);
  const aiEl = addAI();
  const bubble = aiEl.querySelector('.bubble-ai');

  let acc = '';
  let thinkingText = '';
  let sources = [];
  let rafPending = false;
  let sessionIdAtSend = state.sessionId;

  // 深度模式：思考阶段把 reasoning 显示成"正在深度思考"，让反馈可见、不像卡死。
  // 正文开始后折叠成一行摘要，正文照常流式渲染。
  const paint = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      let thinkHtml = '';
      if (thinkingText.trim()) {
        if (acc) {
          thinkHtml = `<details class="think-fold"><summary>已深度思考 ${thinkingText.length} 字 · 展开查看</summary><div class="think-body">${esc(thinkingText.slice(0, 2000))}</div></details>`;
        } else {
          thinkHtml = `<div class="think-live"><span class="think-label">正在深度思考…</span><span class="think-content">${esc(thinkingText.slice(-600))}</span></div>`;
        }
      }
      bubble.innerHTML = thinkHtml + (acc ? md(acc) + '<span class="caret"></span>' : (thinkingText.trim() ? '' : '<div class="thinking"><i></i><i></i><i></i></div>')) + sourcesHtml(sources);
      scrollToBottom();
    });
  };

  const controller = new AbortController();
  state.abort = controller;

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        clientId: state.clientId,
        sessionId: state.sessionId,
        message: text,
        searchMode: state.searchMode,
        depth: state.deep ? 'deep' : 'fast',
      }),
    });

    if (!res.ok || !res.body) {
      const err = await res.text().catch(() => '');
      throw new Error(err.slice(0, 200) || `请求失败 ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';

      for (const chunk of chunks) {
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        let evt;
        try {
          evt = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }

        if (evt.type === 'meta') {
          state.sessionId = evt.sessionId;
        } else if (evt.type === 'sources') {
          sources = evt.sources || [];
          paint();
        } else if (evt.type === 'thinking') {
          thinkingText += evt.text || '';
          paint();
        } else if (evt.type === 'delta') {
          acc += evt.text || '';
          paint();
        } else if (evt.type === 'kbAdded') {
          state.kb = { stats: evt.stats, extra: state.kb?.extra || {} };
          const a = evt.added || {};
          // 把新名字补进本地视图
          const ex = state.kb.extra;
          for (const k of ['needs', 'emotions', 'traits']) {
            ex[k] = [...(ex[k] || []), ...(a[k] || []).map((x) => ({ name: x.name, id: x.id }))];
          }
          renderKB();
          const n = (a.needs?.length || 0) + (a.emotions?.length || 0) + (a.traits?.length || 0);
          if (n) toast(`已把 ${n} 个新元素补进知识库`);
        } else if (evt.type === 'error') {
          throw new Error(evt.message || '模型出错了');
        }
      }
    }

    const thinkFold = thinkingText.trim()
      ? `<details class="think-fold"><summary>深度思考过程（${thinkingText.length} 字）· 展开查看</summary><div class="think-body">${esc(thinkingText.slice(0, 4000))}</div></details>`
      : '';
    bubble.innerHTML = thinkFold + (acc ? md(acc) : '') + sourcesHtml(sources) + (acc ? actionsHtml(acc) : '');
    if (acc) bindExport(bubble, () => acc);
    scrollToBottom();

    if (!acc.trim() && !thinkingText.trim()) {
      bubble.classList.add('error');
      bubble.textContent = '这次没生成内容，再试一次？';
    }
  } catch (err) {
    const aborted = err?.name === 'AbortError';
    bubble.classList.add('error');
    if (aborted) {
      bubble.innerHTML = acc ? md(acc) + '<p style="color:var(--muted);font-size:12px">（已停止）</p>' : '已停止。';
    } else {
      const msg = String(err?.message || err);
      let tip;
      if (/1113|余额不足|无可用资源包|recharge|insufficient_balance|Insufficient Balance/i.test(msg)) {
        tip = 'DeepSeek 账户余额不足，充值后重试即可。';
      } else if (/402|payment/i.test(msg)) {
        tip = 'DeepSeek 账户余额不足，充值后重试即可。';
      } else if (/401|invalid.*key|unauthorized|Authentication Fails/i.test(msg)) {
        tip = 'DeepSeek Key 无效或已过期，检查 .env 或 Netlify 环境变量。';
      } else if (/timeout|超时|abort/i.test(msg)) {
        tip = '请求超时（深度模式思考 + 输出较长，可能超过 60 秒上限）。可重试，或关掉深度思考再试。';
      } else {
        tip = `出错了：${msg}`;
      }
      bubble.textContent = tip;
    }
  } finally {
    state.streaming = false;
    state.abort = null;
    setStreamingUI(false);

    // 后台同步记忆（串行，避免乱序覆盖）
    if (acc.trim() && state.sessionId) {
      state.syncQueue = state.syncQueue
        .then(() => syncMemory(state.sessionId))
        .catch(() => {});
    }
    if (sessionIdAtSend !== state.sessionId) refreshSessions();
  }
}

const SEND_ICON =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
const STOP_ICON = '<span class="stop-ico"></span>';

function setStreamingUI(on) {
  const btn = $('sendBtn');
  btn.innerHTML = on ? STOP_ICON : SEND_ICON;
  btn.classList.toggle('is-stop', on);
  btn.disabled = on ? false : !$('input').value.trim();
  $('input').setAttribute('aria-busy', String(on));
}

async function syncMemory(sessionId) {
  try {
    const res = await fetch('/api/memory/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: state.clientId, sessionId }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data.changed) {
      await refreshBootstrapSilent();
    }
  } catch {
    /* 记忆同步失败不影响对话 */
  }
}

async function refreshSessions() {
  try {
    const res = await fetch(`/api/bootstrap?cid=${encodeURIComponent(state.clientId)}`);
    const data = await res.json();
    state.sessions = data.sessions || [];
    renderDrawer();
  } catch {}
}

async function refreshBootstrapSilent() {
  const data = await bootstrap(true);
  if (data) {
    state.memories = data.memories || [];
    state.user = data.user || state.user;
    setMemState();
    renderDrawer();
  }
}

/* ---------------- 启动 ---------------- */

async function bootstrap(silent = false) {
  try {
    const res = await fetch(`/api/bootstrap?cid=${encodeURIComponent(state.clientId)}`);
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    state.user = data.user;
    state.memories = data.memories || [];
    state.sessions = data.sessions || [];
    state.storage = data.storage;
    state.models = data.models;
    state.kb = data.kb || state.kb;
    return data;
  } catch (err) {
    if (!silent) {
      chat.innerHTML = `<div class="welcome"><h1>连不上服务</h1><p>${esc(
        String(err.message).slice(0, 200)
      )}</p></div>`;
    }
    return null;
  }
}

async function init() {
  state.clientId = loadClientId();
  await bootstrap();
  setMemState();
  renderWelcome();
  renderChips();
  renderDrawer();

  $('setSearch').checked = state.searchMode !== 'off';
  $('setDepth').checked = state.deep;
  $('searchToggle').querySelector('span').textContent =
    state.searchMode === 'on' ? '联网·开' : '联网·自动';
}

/* ---------------- 事件 ---------------- */

function autoGrow() {
  const el = $('input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 132) + 'px';
}

$('input').addEventListener('input', () => {
  autoGrow();
  $('sendBtn').disabled = !$('input').value.trim();
});

const isTouch = window.matchMedia('(pointer: coarse)').matches;

$('input').addEventListener('keydown', (e) => {
  // 触屏设备 Enter 只换行，避免手机误发
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouch) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.streaming) {
    state.abort?.abort();
    return;
  }
  const text = $('input').value;
  $('input').value = '';
  autoGrow();
  $('sendBtn').disabled = true;
  send(text);
});

$('searchToggle').addEventListener('click', () => {
  const modes = ['auto', 'on', 'off'];
  const labels = { auto: '联网·自动', on: '联网·开', off: '联网·关' };
  const idx = modes.indexOf(state.searchMode);
  state.searchMode = modes[(idx + 1) % 3];
  $('searchToggle').setAttribute('aria-pressed', state.searchMode === 'on' ? 'true' : 'false');
  $('searchToggle').querySelector('span').textContent = labels[state.searchMode];
  $('setSearch').checked = state.searchMode !== 'off';
  toast(labels[state.searchMode]);
});

$('depthToggle').addEventListener('click', () => {
  state.deep = !state.deep;
  $('depthToggle').setAttribute('aria-pressed', String(state.deep));
  $('setDepth').checked = state.deep;
  $('modelName').textContent = state.deep ? state.models?.deep || '—' : state.models?.chat || '—';
  toast(state.deep ? '深度思考：开（更慢）' : '深度思考：关');
});

$('setSearch').addEventListener('change', (e) => {
  state.searchMode = e.target.checked ? 'auto' : 'off';
  $('searchToggle').setAttribute('aria-pressed', 'false');
  $('searchToggle').querySelector('span').textContent = e.target.checked ? '联网·自动' : '联网·关';
});

$('setDepth').addEventListener('change', (e) => {
  state.deep = e.target.checked;
  $('depthToggle').setAttribute('aria-pressed', String(state.deep));
  $('modelName').textContent = state.deep ? state.models?.deep || '—' : state.models?.chat || '—';
});

function openDrawer() {
  $('drawer').hidden = false;
  document.body.style.overflow = 'hidden';
  renderDrawer();
}
function closeDrawer() {
  $('drawer').hidden = true;
  document.body.style.overflow = '';
}

$('menuBtn').addEventListener('click', openDrawer);
$('drawerClose').addEventListener('click', closeDrawer);
$('drawerMask').addEventListener('click', closeDrawer);
$('newBtn').addEventListener('click', newSession);

$('copyCode').addEventListener('click', async () => {
  const code = state.user?.code;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    toast('记忆码已复制');
  } catch {
    toast(code);
  }
});

$('restoreBtn').addEventListener('click', async () => {
  const code = prompt('输入你的记忆码（形如 CY-XXXXX）：');
  if (!code) return;
  try {
    const res = await fetch('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: state.clientId, code }),
    });
    const data = await res.json();
    if (!res.ok) return toast(data.error || '恢复失败');
    await refreshBootstrapSilent();
    newSession();
    toast('记忆已接回');
  } catch {
    toast('恢复失败，检查网络');
  }
});

chat.addEventListener('scroll', () => {
  $('topbar')?.classList.toggle('scrolled', chat.scrollTop > 4);
});

/* ---------------- 导出：知识库 Excel / 对话 Word ---------------- */

/** 知识库新增元素 → Excel（表头、三张表与原库一致） */
$('exportKbBtn').addEventListener('click', () => {
  const extra = state.kb?.extra || {};
  const n =
    (extra.needs?.length || 0) + (extra.emotions?.length || 0) + (extra.traits?.length || 0);
  if (!n) return toast('知识库还没有新增元素，聊几轮让模型补充后再导出');
  downloadBlob(buildKBXlsx(extra), `推演-知识库新增元素-${stamp()}.xlsx`);
  toast(`已导出 ${n} 条新增元素（Excel）`);
});

/** 当前会话全部对话 → Word */
$('exportChatWordBtn').addEventListener('click', async () => {
  if (!state.sessionId) return toast('当前还没有对话可导出');
  try {
    const res = await fetch(`/api/session/${state.sessionId}?cid=${encodeURIComponent(state.clientId)}`);
    if (!res.ok) throw new Error('not found');
    const data = await res.json();
    const lines = [];
    for (const m of data.messages || []) {
      if (m.role === 'user') lines.push(`我：${m.content}`);
      else lines.push(m.content || '');
      lines.push('');
    }
    if (!lines.join('').trim()) return toast('这个会话还没有内容');
    downloadBlob(buildDocx(lines.join('\n'), `推演 · ${data.session?.title || '对话记录'}`), `推演对话-${stamp()}.docx`);
    toast('Word 已生成');
  } catch {
    toast('导出失败，检查网络');
  }
});

/* ---------------- 本地数据备份 ---------------- */

$('exportBtn').addEventListener('click', async () => {
  const cid = encodeURIComponent(state.clientId);

  // 先探一下有多少内容，好在提示里说清楚
  let note = '';
  try {
    const info = await (await fetch(`/api/backup?cid=${cid}`)).json();
    if (info.error) return toast(info.error);
    note = ` · ${info.counts.messages} 条对话`;
  } catch {
    /* 探测失败也照样下载 */
  }

  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(
    d.getDate()
  ).padStart(2, '0')}`;

  const a = document.createElement('a');
  a.href = `/api/backup?cid=${cid}&download=1`;
  a.download = `推演备份-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();

  toast(`备份文件已生成${note}`);
});

$('importBtn').addEventListener('click', () => $('importFile').click());

$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) return toast('文件太大了（>20MB）');

  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    return toast('文件不是有效的 JSON');
  }
  if (data.app !== 'tuiyan') return toast('这不是推演的备份文件');

  const ok = confirm(
    `将从备份恢复：${data.counts?.messages ?? '?'} 条对话、${data.counts?.memories ?? '?'} 条记忆。\n现有内容不会被删除，只会合并。继续？`
  );
  if (!ok) return;

  try {
    const res = await fetch('/api/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: state.clientId, data }),
    });
    const out = await res.json();
    if (!res.ok) return toast(out.error || '恢复失败');
    await refreshBootstrapSilent();
    renderDrawer();
    const n = out.added?.messages || 0;
    const m = out.added?.memories || 0;
    toast(`已恢复：${n} 条对话 · ${m} 条记忆`);
  } catch {
    toast('恢复失败');
  }
});

// 键盘弹出时保持输入框可见
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    if (atBottom()) scrollToBottom(true);
  });
}

// 首次点击引导（部分浏览器要求手势后才允许滚动）
chat.addEventListener('click', (e) => {
  const a = e.target.closest('.source-item');
  if (a) e.stopPropagation();
});

init();
