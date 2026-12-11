import KB from './data/kb-data.js';

let _base = null; // 基础库（Excel 编译，重建时会被覆盖）
let _extra = null; // 增量库（模型补充，独立存储，重建不覆盖）
let _merged = null; // 合并后的库，改动时失效
let _sink = null; // 增量库落盘回调（由 server.js 注入）

const EMPTY_EXTRA = () => ({ needs: [], emotions: [], traits: [] });

/** 注入增量库（server.js 启动时从 kb-extra.json 读入） */
export function injectExtra(extra) {
  _extra = extra && typeof extra === 'object' ? extra : EMPTY_EXTRA();
  _merged = null;
}

/** 注册增量库落盘回调 */
export function setExtraSink(fn) {
  _sink = fn;
}

function base() {
  if (!_base) _base = KB;
  return _base;
}

function extra() {
  if (!_extra) _extra = EMPTY_EXTRA();
  return _extra;
}

/** 合并基础库 + 增量库，返回统一视图 */
export function getKB() {
  if (_merged) return _merged;
  const b = base();
  const e = extra();
  _merged = {
    version: b.version,
    stats: {
      needs: b.needs.length + (e.needs?.length || 0),
      emotions: b.emotions.length + (e.emotions?.length || 0),
      traits: b.traits.length + (e.traits?.length || 0),
    },
    baseStats: b.stats,
    needs: [...b.needs, ...(e.needs || [])],
    emotions: [...b.emotions, ...(e.emotions || [])],
    traits: [...b.traits, ...(e.traits || [])],
  };
  return _merged;
}

/** 返回增量库内容（供前端展示 / 备份） */
export function getExtra() {
  return extra();
}

const normName = (s) => String(s || '').replace(/^更/, '').replace(/[\s·]/g, '').toLowerCase();

// 空洞套话：单独出现或整句都是这些词时视为编造，拒收（用户要"有就是有，没有就不加"）
const FLUFF = /^(更好的?体验|方便实用|提升效率|降低成本|更方便|更快捷|更高效|更智能|更美好|更优质|更舒适|更人性化|用户体验|降本增效|提高效率|满足需求|一种.*的需求|更加.*|非常.*|特别.*)[。！!,\s]*$/;

/**
 * 把模型补充的新元素写入增量库。
 * 自动去重（与基础库+增量库现有名称比对）、分配连续编号。
 * 另有质量门槛：描述太空洞（没有实质内容）的条目直接拒收。
 * 返回 { added: {needs,emotions,traits}, skipped: [...], stats }
 */
export async function addElements(candidates = {}) {
  const e = extra();
  const b = base();
  const added = { needs: [], emotions: [], traits: [] };
  const skipped = [];

  for (const kind of ['needs', 'emotions', 'traits']) {
    const list = Array.isArray(candidates[kind]) ? candidates[kind] : [];
    const existing = new Set(
      [...b[kind], ...e[kind]].map((x) => normName(x.name))
    );
    const single = kind === 'needs' ? '需求' : kind === 'emotions' ? '情绪' : '特质';
    // 新编号从基础库该类最大值 + 1 起，避开增量库已用编号
    const maxId =
      Math.max(0, ...b[kind].map((x) => Number(x.id) || 0), ...e[kind].map((x) => Number(x.id) || 0));
    let nextId = maxId + 1;

    for (const raw of list.slice(0, 6)) {
      const name = String(raw?.name || '').replace(/\s+/g, ' ').trim().slice(0, 16);
      if (!name || existing.has(normName(name))) {
        skipped.push(`${single}「${name || '空'}」重复或无效`);
        continue;
      }
      // 质量门槛：核心描述字段太空洞（没有场景、没有机制）的拒收，
      // 否则库里会堆满"更好的体验""方便实用"这类废话条目
      const coreDesc = String(raw?.desc || raw?.logic || raw?.trigger || '').replace(/\s+/g, '');
      if (coreDesc.length < 10 || FLUFF.test(coreDesc)) {
        skipped.push(`${single}「${name}」描述太空洞/套话，拒收`);
        continue;
      }
      existing.add(normName(name));
      const item = normalizeItem(kind, { ...raw, name, id: nextId++ });
      e[kind].push(item);
      added[kind].push({ id: item.id, name: item.name });
    }
  }

  if (Object.values(added).some((a) => a.length)) {
    _merged = null;
    if (typeof _sink === 'function') {
      try {
        // 必须 await：Netlify 函数在响应返回后会被冻结，
        // 不等落盘完成就 return，写入会直接丢失（表现为"新元素第二次用就没了"）
        await _sink(JSON.parse(JSON.stringify(e)));
      } catch (err) {
        console.warn('  [知识库] 增量落盘失败：', err?.message || err);
      }
    }
  }
  return { added, skipped };
}

/** 把模型给的松散字段补齐成与基础库一致的结构 */
function normalizeItem(kind, r) {
  const pick = (v, max = 400) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  if (kind === 'needs') {
    return { id: r.id, name: r.name, desc: pick(r.desc), history: pick(r.history) };
  }
  if (kind === 'emotions') {
    return {
      id: r.id,
      name: r.name,
      desc: pick(r.desc),
      trigger: pick(r.trigger),
      history: pick(r.history),
      note: pick(r.note),
    };
  }
  return {
    id: r.id,
    name: r.name,
    logic: pick(r.logic),
    pain: pick(r.pain),
    evolution: pick(r.evolution),
    emotion: pick(r.emotion),
    fit: pick(r.fit),
    unfit: pick(r.unfit),
    combo: pick(r.combo),
    cost: pick(r.cost),
    driver: pick(r.driver),
    next: pick(r.next),
    origin: 'model-added',
  };
}

/** 需求 + 情绪：全量（体量小，是判断的底座） */
export function renderFoundation() {
  const kb = getKB();
  const needLines = kb.needs
    .map((n) => `需求#${n.id} ${n.name}｜${n.desc}｜演化：${n.history}`)
    .join('\n');
  const emoLines = kb.emotions
    .map((e) => `情绪#${e.id} ${e.name}｜${e.desc}｜触发：${e.trigger}｜营造史：${e.history}`)
    .join('\n');
  return { needLines, emoLines };
}

const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/**
 * 随机组合模式：服务端真随机抽样。
 * 模型自己"随机"永远挑熟面孔，所以由代码从三张表随机抽一批条目，
 * 注入为本轮唯一元素池，保证每次抽到的都是不同角落的条目。
 */
export function samplePool(sizes = { traits: 12, emotions: 10, needs: 10 }) {
  const kb = getKB();
  const pick = (arr, n) => shuffle(arr).slice(0, Math.min(n, arr.length));
  return {
    traits: pick(kb.traits, sizes.traits),
    emotions: pick(kb.emotions, sizes.emotions),
    needs: pick(kb.needs, sizes.needs),
  };
}

/** 特质索引：名称 + 替代逻辑，让模型知道"有哪些武器" */
export function renderTraitIndex() {
  const kb = getKB();
  return kb.traits.map((t) => `特质#${t.id} ${t.name}：${t.logic}`).join('\n');
}

/** 完整特质卡（按需注入） */
export function renderTraitCard(t) {
  return `特质#${t.id} ${t.name}
- 替代逻辑：${t.logic}
- 旧方式致命痛点：${t.pain}
- 演化路径：${t.evolution}
- 用户情绪：${t.emotion}
- 适用：${t.fit}｜不适用：${t.unfit}
- 可组合：${t.combo}
- 潜在代价：${t.cost}｜驱动源：${t.driver}｜延展：${t.next}`;
}

const NOISE = new Set([
  '我想', '想做', '做一', '一个', '个给', '我们', '你们', '他们', '觉得', '怎么', '如何',
  '可以', '这个', '那个', '什么', '是不', '不是', '有没', '没有', '帮我', '看看', '认为',
  '怎样', '的话', '就是', '还是', '因为', '所以', '但是', '如果', '现在', '目前', '已经',
  '应该', '需要', '能不', '不能', '一家', '个产', '产品', '服务', '创业', '想法', '项目',
]);

const bigram = (s) => {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/[\s，。、；：！？,.;:!?"'（）()【】《》\-—_+]/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  if (clean.length === 1) set.add(clean);
  return set;
};

/**
 * 轻量检索：bigram 命中加权，返回最相关的特质卡。
 * 纯本地、毫秒级，无需分词库。
 */
export function retrieveTraits(query, topK = 8) {
  const kb = getKB();
  const q = new Set([...bigram(query)].filter((g) => !NOISE.has(g)));
  if (!q.size) return [];

  const scored = kb.traits.map((t) => {
    const fields = [
      [t.name, 7],
      [t.logic, 5],
      [t.pain, 5],
      [t.emotion, 2],
      [t.fit, 1.5],
      [t.evolution, 1],
      [t.next, 1],
    ];
    let score = 0;
    let distinctHits = 0;

    for (const [text, weight] of fields) {
      const grams = bigram(text);
      let hit = 0;
      for (const g of q) if (grams.has(g)) hit++;
      if (hit) {
        score += hit * weight;
        distinctHits += hit;
      }
    }

    // 用户直接说出了特质名（去掉"更"）——强信号
    const bare = t.name.replace(/^更/, '');
    if (query.includes(bare)) score += 24;
    if (query.includes(t.name)) score += 30;

    return { t, score, distinctHits };
  });

  return scored
    .filter((s) => s.score >= 8 && s.distinctHits >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((s) => s.t);
}

/** 按名称精确拿特质（模型在回答里引用 #12 时，前端可回链） */
export function getTraitById(id) {
  return getKB().traits.find((t) => t.id === Number(id)) || null;
}

export function kbStats() {
  return getKB().stats;
}
