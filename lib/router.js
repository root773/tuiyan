import { createStore } from './store.js';
import {
  buildStaticPrompt,
  buildMemorySection,
  buildTraitCardsSection,
  buildSearchSection,
  buildRandomPoolSection,
  buildUsedIdeasSection,
} from './prompt.js';
import { retrieveTraits, getExtra, addElements, getKB, samplePool } from './kb.js';
import { chatStream, chatOnce, webSearch, MODELS } from './zhipu.js';
import { extractMemory } from './memory.js';

let _store = null;
let _injected = null;

/** 本地开发时注入落盘版 store（Edge 环境不需要） */
export function injectStore(inst) {
  _injected = inst;
}

function store() {
  if (_injected) return _injected;
  if (!_store) _store = createStore();
  return _store;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });

const REALTIME = /最新|现在|今年|去年|本月|近期|当前|目前|政策|法规|融资|市场规模|竞品|对手|行业|数据|报告|价格|趋势|新闻|发布|营收|份额|估值|投资|销量|榜单|进展/;

/** 组合 / 盘点 / 分析类提问 → 值得触发一次补库分析 */
function isGrowthCandidate(text, answer = '') {
  const dim = ['特质', '情绪', '需求'].filter((w) => text.includes(w)).length;
  const comboish = /组合|结合|交叉|搭配|盘点|列举|细分|生成.*创意|产品创意/.test(text);
  const analysisish = /创新|分析|拆解|亮点|值得学|受欢迎|爆款|为什么.*火/.test(text);
  // 模型在回答里点出了知识库盲区（按「知识库会生长」规则产出了新元素线索）
  const blindSpot = /盲区|装不下|表里没有|应该是一条新的/.test(answer);
  return (dim >= 2 && comboish) || (dim >= 1 && analysisish) || blindSpot;
}

/**
 * 专用补库调用：对话结束后用轻量模型分析本轮产品，产出知识库新元素。
 * 与主对话流分离，jsonMode 强制合法 JSON，模型遵循度远高于正文尾部夹带。
 */
async function enrichKB(userText, answerText) {
  const kb = getKB();
  const list = (arr) => arr.map((x) => x.name).join('、') || '（空）';
  const system = `你是创业知识库的录入员。任务：把本轮对话里**真实出现**的、库里还没有的需求 / 情绪 / 特质，按下面三张表的表头逐列录入。

【最高原则：有就是有，没有就是没有】
- 每一列只填对话里真实出现、能明确对应上的内容。
- 对话里没涉及的列，一律填空字符串 ""；绝不编造，绝不用"更好的体验""方便实用""提升效率""降低成本"这类套话凑数——写出套话就是编造，直接判错。
- 宁可一条都不加，也不要凑数。判断该不该加：它是不是一个能反复出现的真实模式？某个人的一次具体抱怨、纯形容词，都不加。
- 与现有条目语义相同或明显相近的不加（判断看语义不看字面：已有"更无感"就别加"更无感存在"）。现有清单在下面，先扫一遍。
- 每类最多 2 条，一条都不值得加就给空数组 []。

【按表头逐列填，列名一字不差】
需求表（列名：需求｜核心描述｜从古至今的满足方式）
- name 需求：4-10 字短名
- desc 核心描述：这是什么需求、在什么场景下出现，必须带具体场景（写不出场景就别加这条）
- history 从古至今的满足方式：对话里提到演化/现状就填，没提就 ""

情绪表（列名：情绪名称｜核心描述｜产生方式｜从古至今的营造方式｜特点及说明）
- name 情绪名称：一种可命名的感受
- desc 核心描述：什么感受、在什么场景下产生，带场景（写不出就别加）
- trigger 产生方式：什么触发了它，有就填没有就 ""
- history 营造方式：有就填没有就 ""
- note 特点及说明：有就填没有就 ""

特质表（列名：特质名称｜替代逻辑｜旧方式的致命痛点｜产品/服务变化过程｜用户感知到的情绪｜适用场景｜不适用场景｜可组合的特质｜潜在代价｜主要驱动源｜延展方向）
- name 特质名称：以"更"开头，4-10 字
- logic 替代逻辑：替代了什么旧方式、在什么场景下，带场景（写不出就别加这条）
- 其余 pain / evolution / emotion / fit / unfit / combo / cost / driver / next：对话里明确提到才填，没提就 ""

只输出 JSON，三类都必须有（没有就给 []），每个对象都要包含该表的全部列，没信息的列填空字符串 ""：
{"needs":[{"name":"","desc":"","history":""}],"emotions":[{"name":"","desc":"","trigger":"","history":"","note":""}],"traits":[{"name":"","logic":"","pain":"","evolution":"","emotion":"","fit":"","unfit":"","combo":"","cost":"","driver":"","next":""}]}`;

  const user = `用户输入：${userText.slice(0, 300)}

本轮回答（供你了解上下文）：${answerText.slice(0, 1800)}

现有条目——
需求：${list(kb.needs)}
情绪：${list(kb.emotions)}
特质：${list(kb.traits)}`;

  const { content } = await chatOnce({
    model: MODELS.utility,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.3,
    maxTokens: 2600,
    jsonMode: true,
  });

  const parsed = JSON.parse(content);
  // 只认识别出的三类，防模型乱加字段
  const out = {};
  for (const k of ['needs', 'emotions', 'traits']) {
    out[k] = Array.isArray(parsed[k]) ? parsed[k] : [];
  }
  return out;
}

function needsSearch(text) {
  return REALTIME.test(text);
}

/** 用户要求"随机组合"→ 服务端真随机抽样元素池（模型自己随机永远挑熟面孔） */
function wantsRandomPool(text) {
  if (!/随机|随便|任意/.test(text)) return false;
  const dims = ['特质', '情绪', '需求'].filter((w) => text.includes(w)).length;
  return dims >= 2;
}

/** "继续 / 再来一批 / 换创意"类追问：上一轮是组合/矩阵类输出时，注入新随机池支持换一批 */
function isComboContinuation(text, history) {
  if (!/继续|再来|换一批|换创意|换个创意|换一批创意|换一些创意|再给|多来|接着|更多|还有吗|其他的|生成不同|换一些|来点新的|换一换|重新给/.test(text)) return false;
  const prev = [...(history || [])].reverse().find((m) => m.role === 'assistant');
  return !!(prev && /淘汰的|禁用机制|最终产品创意|保留的/.test(prev.content));
}

/**
 * 从历史 assistant 回复里抽出已经生成过的创意产品名，做成显式去重黑名单。
 * 覆盖组合模式「**1. 产品名**：」、矩阵模式「情绪#.. → 产品名」两种格式。
 */
function extractUsedIdeas(history) {
  const names = [];
  const re = [
    /\*\*\s*\d+\.\s*([^*\n：:]{1,24})\*\*\s*[：:]/g, // **1. 产品名**：机制
    /(?:→|-\>)\s*([^*\n：:]{1,24})\*\*\s*[：:]/g, // 情绪#X 名 → 产品名**：机制
  ];
  for (const m of history || []) {
    if (m.role !== 'assistant') continue;
    const c = String(m.content || '');
    if (!/最终产品创意|保留的|禁用机制/.test(c)) continue;
    for (const r of re) {
      let g;
      while ((g = r.exec(c))) {
        const name = g[1].trim();
        if (name && !/^\d+$/.test(name) && name.length >= 2) names.push(name);
      }
    }
  }
  return names;
}

function sse(handler) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (obj) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          closed = true;
        }
      };
      try {
        await handler(send);
      } catch (err) {
        send({ type: 'error', message: String(err?.message || err).slice(0, 300) });
      } finally {
        if (!closed) {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...CORS,
    },
  });
}

const trim = (s, n) => String(s || '').slice(0, n);

/* ------------------------------------------------------------------ */

async function bootstrap(url) {
  const cid = url.searchParams.get('cid');
  if (!cid) return json({ error: '缺少 clientId' }, 400);

  const s = store();
  const user = await s.ensureUser(cid);
  const [memories, sessions] = await Promise.all([s.listMemories(cid, 30), s.listSessions(cid, 20)]);

  return json({
    user: {
      id: user.id,
      code: user.code,
      nickname: user.nickname || '',
      profile: user.profile || {},
    },
    memories: (memories || []).map((m) => ({
      id: m.id,
      kind: m.kind,
      title: m.title,
      content: m.content,
      created_at: m.created_at,
    })),
    sessions: (sessions || []).map((x) => ({
      id: x.id,
      title: x.title,
      updated_at: x.updated_at,
    })),
    storage: s.kind,
    models: { chat: MODELS.fast, deep: MODELS.deep },
    kb: { stats: getKB().stats, baseStats: getKB().baseStats, extra: getExtra() },
  });
}

async function chat(request) {
  const body = await request.json();
  const { clientId, message } = body || {};
  if (!clientId || !message || !String(message).trim()) {
    return json({ error: '参数不完整' }, 400);
  }

  const s = store();
  const user = await s.ensureUser(clientId);

  let sessionId = body.sessionId;
  let session = sessionId ? await s.getSession(sessionId) : null;
  if (!session || session.user_id !== clientId) {
    const title = trim(String(message).replace(/\s+/g, ' '), 15);
    session = await s.createSession(clientId, title);
    sessionId = session.id;
  }

  const history = await s.getMessages(sessionId, 40);
  const rawMessage = String(message);
  await s.addMessage({
    sessionId,
    userId: clientId,
    role: 'user',
    content: rawMessage,
    sources: [],
  });

  const depth = body.depth === 'deep' ? 'deep' : 'fast';
  const model = depth === 'deep' ? MODELS.deep : MODELS.fast;

  const recentUserText = [message, ...history.filter((m) => m.role === 'user').slice(-2).map((m) => m.content)]
    .join(' ');

  let searchResults = [];
  const mode = body.searchMode || 'auto';
  const wantSearch = mode === 'on' || (mode === 'auto' && needsSearch(recentUserText));

  if (wantSearch) {
    try {
      searchResults = await webSearch(String(message), { count: 6 });
    } catch (e) {
      searchResults = [];
    }
  }

  const traits = retrieveTraits(recentUserText, 10);

  const continuation = isComboContinuation(rawMessage, history);
  const randomPool = wantsRandomPool(rawMessage) || continuation ? samplePool() : null;
  // 换一批时把历史里给过的产品名做成显式黑名单，注入 system（不受 msgs 的 1500 字裁剪影响）
  const usedIdeas = continuation ? extractUsedIdeas(history) : [];

  const system =
    buildStaticPrompt() +
    buildMemorySection(user.profile || {}, []) +
    buildTraitCardsSection(traits) +
    buildRandomPoolSection(randomPool) +
    buildUsedIdeasSection(usedIdeas) +
    buildSearchSection(searchResults);

  const msgs = [
    { role: 'system', content: system },
    ...history.slice(-10).map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      // 组合/盘点回复可达 2600 字，裁太短会让模型看不到上一轮已给的创意 → 换一批时重复
      content: trim(m.content, 2800),
    })),
    { role: 'user', content: rawMessage },
  ];

  return sse(async (send) => {
    send({ type: 'meta', sessionId, model, traits: traits.map((t) => ({ id: t.id, name: t.name })) });
    if (searchResults.length) send({ type: 'sources', sources: searchResults });

    let full = '';
    let thinking = '';
    // 盘点/组合模式要列多个条目并展开介绍，输出上限调高；推敲模式仍由提示词约束在 300 字内
    // 深度模式 reasoner：思考阶段把 reasoning_content 推给前端，避免长时间无反馈像卡死
    for await (const chunk of chatStream({ model, messages: msgs, temperature: 0.65, maxTokens: 4096 })) {
      if (chunk.kind === 'thinking') {
        thinking += chunk.text;
        if (depth === 'deep') send({ type: 'thinking', text: chunk.text });
      } else {
        full += chunk.text;
        send({ type: 'delta', text: chunk.text });
      }
    }

    // 兜底：reasoner 偶尔只产出思考、正文为空（流被上游/网关提前切断）。
    // 此时把思考整理成可见正文，至少让用户看到内容，而不是空白"深度思考用不了"。
    if (!full.trim() && thinking.trim()) {
      full = thinking.trim();
      send({ type: 'delta', text: full });
    }

    // 补库：对话结束后用轻量模型分析本轮，把新元素写进知识库（增量持久化）
    let kbAdded = null;
    if (isGrowthCandidate(rawMessage, full)) {
      try {
        const candidates = await enrichKB(rawMessage, full);
        if (Object.values(candidates).some((a) => a.length)) {
          // await：确保 Supabase 落盘完成后再结束响应，否则 serverless 会丢写入
          kbAdded = await addElements(candidates);
        }
      } catch (err) {
        console.warn('  [知识库] 补库调用失败：', err?.message || err);
      }
    }

    await s.addMessage({
      sessionId,
      userId: clientId,
      role: 'assistant',
      content: full,
      sources: searchResults,
    });
    await s.touchSession(sessionId, trim(String(message).replace(/\s+/g, ' '), 15));

    if (kbAdded) {
      send({
        type: 'kbAdded',
        added: kbAdded.added,
        skipped: kbAdded.skipped,
        stats: getKB().stats,
      });
    }
    send({ type: 'done', sessionId, chars: full.length });
  });
}

async function memorySync(request) {
  const { clientId, sessionId } = await request.json();
  if (!clientId || !sessionId) return json({ error: '参数不完整' }, 400);

  const s = store();
  const user = await s.getUser(clientId);
  if (!user) return json({ error: '用户不存在' }, 404);

  const messages = await s.getMessages(sessionId, 20);
  if (messages.length < 2) return json({ ok: true, changed: false });

  const recentMemories = await s.listMemories(clientId, 12);
  const result = await extractMemory({
    prevProfile: user.profile || {},
    messages,
    recentMemories,
  });
  if (!result || !result.changed) return json({ ok: true, changed: false });

  if (result.profile) await s.updateProfile(clientId, result.profile);

  const seen = new Set((recentMemories || []).map((m) => String(m.content || '').slice(0, 14)));
  for (const m of result.memories || []) {
    if (!m?.content) continue;
    const key = String(m.content).slice(0, 14);
    if (seen.has(key)) continue; // 服务端兜底去重
    seen.add(key);
    await s.addMemory({
      userId: clientId,
      sessionId,
      kind: m.kind || 'note',
      title: trim(m.title, 20),
      content: trim(m.content, 120),
    });
  }
  await s.pruneMemories(clientId, 60);

  return json({ ok: true, changed: true, profile: result.profile || null });
}

async function restore(request) {
  const { clientId, code } = await request.json();
  const c = String(code || '').trim().toUpperCase();
  if (!clientId || !c) return json({ error: '请输入记忆码' }, 400);

  const s = store();
  const found = await s.findByCode(c);
  if (!found) return json({ error: '没找到这个记忆码' }, 404);
  if (found.id === clientId) return json({ ok: true, user: { code: found.code } });

  // 把记忆码迁移到当前设备
  await s.updateUser(found.id, { code: null });
  await s.ensureUser(clientId);
  await s.updateUser(clientId, { code: found.code, profile: found.profile || {} });

  return json({ ok: true, user: { code: found.code } });
}

/** 导出这台设备上当前用户的全部数据 */
async function backup(url) {
  const cid = url.searchParams.get('cid');
  if (!cid) return json({ error: '缺少 clientId' }, 400);

  const s = store();
  if (typeof s.dumpUser !== 'function') return json({ error: '当前存储不支持导出' }, 400);

  const data = await s.dumpUser(cid);
  if (!data) return json({ error: '用户不存在' }, 404);

  const payload = {
    app: 'tuiyan',
    version: 1,
    exportedAt: new Date().toISOString(),
    code: data.code,
    profile: data.profile || {},
    sessions: data.sessions || [],
    messages: data.messages || [],
    memories: data.memories || [],
    kbExtra: getExtra(),
    counts: {
      sessions: (data.sessions || []).length,
      messages: (data.messages || []).length,
      memories: (data.memories || []).length,
    },
  };

  // download=1 时直接作为附件下载，手机浏览器也能存成文件
  if (url.searchParams.get('download') === '1') {
    const day = new Date().toISOString().slice(0, 10);
    const cn = encodeURIComponent(`推演备份-${day}.json`);
    return new Response(JSON.stringify(payload, null, 1), {
      headers: {
        ...CORS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="tuiyan-backup-${day}.json"; filename*=UTF-8''${cn}`,
        'Cache-Control': 'no-store',
      },
    });
  }

  return json(payload);
}

/** 从备份文件恢复（合并，不覆盖已有内容） */
async function backupImport(request) {
  const body = await request.json();
  const clientId = body?.clientId;
  const data = body?.data;
  if (!clientId) return json({ error: '缺少 clientId' }, 400);
  if (!data || data.app !== 'tuiyan') return json({ error: '这不是推演的备份文件' }, 400);

  const s = store();
  if (typeof s.importUser !== 'function') return json({ error: '当前存储不支持导入' }, 400);

  await s.ensureUser(clientId);
  const added = await s.importUser(clientId, data);

  // 知识库的增量元素跟着备份走（合并，不去重由 importExtra 内部处理）
  if (data.kbExtra && typeof data.kbExtra === 'object') {
    const { addElements } = await import('./kb.js');
    await addElements(data.kbExtra);
  }

  // 记忆码跟着备份走：换设备恢复后，还是原来那个码
  if (data.code) {
    const holder = await s.findByCode(data.code);
    if (!holder || holder.id === clientId) {
      await s.updateUser(clientId, { code: data.code });
    }
  }

  return json({ ok: true, added });
}

async function sessionMessages(url, parts) {
  const cid = url.searchParams.get('cid');
  const sessionId = parts[1];
  if (!cid || !sessionId) return json({ error: '参数不完整' }, 400);

  const s = store();
  const session = await s.getSession(sessionId);
  if (!session || session.user_id !== cid) return json({ error: '会话不存在' }, 404);

  const messages = await s.getMessages(sessionId, 200);
  return json({
    session: { id: session.id, title: session.title },
    messages: messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      sources: m.sources || [],
      created_at: m.created_at,
    })),
  });
}

/* ------------------------------------------------------------------ */

export async function handleRequest(request) {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const head = parts[0] || '';

  try {
    if (head === 'bootstrap' && request.method === 'GET') return await bootstrap(url);
    if (head === 'health') return json({ ok: true, storage: store().kind, kb: true });
    if (head === 'chat' && request.method === 'POST') return await chat(request);
    if (head === 'memory' && parts[1] === 'sync' && request.method === 'POST') return await memorySync(request);
    if (head === 'restore' && request.method === 'POST') return await restore(request);
    if (head === 'backup' && parts[1] === 'import' && request.method === 'POST')
      return await backupImport(request);
    if (head === 'backup' && request.method === 'GET') return await backup(url);
    if (head === 'session' && request.method === 'GET') return await sessionMessages(url, parts);

    return json({ error: 'Not found' }, 404);
  } catch (err) {
    console.error('[api]', err);
    return json({ error: String(err?.message || err).slice(0, 300) }, 500);
  }
}
