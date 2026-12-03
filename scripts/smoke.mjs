/** 端到端冒烟测试：对话 → 记忆抽取 → 新会话回忆 */
const BASE = process.env.BASE || 'http://localhost:8787';
const CID = 'smoke-' + Date.now().toString(36);

async function chat(message, sessionId) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: CID, sessionId, message, searchMode: 'off' }),
  });
  const text = await res.text();
  let out = '';
  let sid = sessionId;
  for (const line of text.split('\n\n')) {
    const l = line.split('\n').find((x) => x.startsWith('data:'));
    if (!l) continue;
    const e = JSON.parse(l.slice(5));
    if (e.type === 'meta') sid = e.sessionId;
    if (e.type === 'delta') out += e.text;
    if (e.type === 'error') throw new Error(e.message);
  }
  return { text: out, sessionId: sid };
}

const t0 = Date.now();

console.log('--- 1. 第一轮 ---');
const r1 = await chat('我准备做一个面向程序员的咖啡订阅，每月寄两包小众豆子，附冲煮参数卡。');
console.log(r1.text.slice(0, 400).replace(/\n+/g, ' '));
console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s, ${r1.text.length}字]`);

console.log('\n--- 2. 记忆抽取 ---');
const m = await fetch(`${BASE}/api/memory/sync`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ clientId: CID, sessionId: r1.sessionId }),
}).then((r) => r.json());
console.log(JSON.stringify(m, null, 1).slice(0, 800));

console.log('\n--- 3. 新会话，看是否记得 ---');
const r2 = await chat('我们继续，你觉得这个想法的最大问题在哪？');
console.log(r2.text.slice(0, 500).replace(/\n+/g, ' '));

const boot = await fetch(`${BASE}/api/bootstrap?cid=${CID}`).then((r) => r.json());
console.log('\n--- 4. 记忆库 ---');
console.log('记忆条数:', boot.memories.length);
console.log('档案:', JSON.stringify(boot.user.profile).slice(0, 500));
