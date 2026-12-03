/** 截图：记忆召回 + 抽屉（上/下两屏） */
import fs from 'node:fs';
const PORT = 9222;
const list = await fetch(`http://localhost:${PORT}/json/list`).then((r) => r.json());
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  }
};
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
const ev = (expression) => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });

await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send('Page.navigate', { url: 'http://localhost:8787' });
await new Promise((r) => setTimeout(r, 1800));

await ev(`localStorage.setItem('tuiyan_cid','${process.env.CID || 'local-test'}'); true`);
await send('Page.navigate', { url: 'http://localhost:8787' });
await new Promise((r) => setTimeout(r, 2500));

async function shot(name, prep, wait = 900) {
  if (prep) {
    await ev(prep);
    await new Promise((r) => setTimeout(r, wait));
  }
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(name, Buffer.from(s.data, 'base64'));
  console.log('saved', name);
}

await shot('.shots/recall.png');
await shot('.shots/drawer-top.png', `document.getElementById('menuBtn').click(); true`);
await shot(
  '.shots/drawer-bottom.png',
  `document.querySelector('.drawer-panel').scrollTop = 99999; true`
);
ws.close();
