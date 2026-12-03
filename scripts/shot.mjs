/** 用 CDP 驱动 headless Chrome：设视口 → 发消息 → 截图 */
import fs from 'node:fs';

const PORT = 9222;
const URL = 'http://localhost:8787';
const OUT = process.env.OUT || '.shots/talk.png';

const list = await fetch(`http://localhost:${PORT}/json/list`).then((r) => r.json());
const page = list.find((t) => t.type === 'page');
if (!page) throw new Error('no page target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res) => (ws.onopen = res));

let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
};

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
});

await send('Page.navigate', { url: URL });
await new Promise((r) => setTimeout(r, 2500));

const evalJs = (expression) =>
  send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });

const msg = process.env.MSG || '我想做一个帮中小企业主自动写周报的 SaaS，每月 99 元，靠谱吗？';

if (process.env.MSG !== '__empty__') {
  await evalJs(`
    (() => {
      const i = document.getElementById('input');
      i.value = ${JSON.stringify(msg)};
      i.dispatchEvent(new Event('input', {bubbles:true}));
      document.getElementById('composer').requestSubmit();
      return true;
    })()
  `);
  await new Promise((r) => setTimeout(r, Number(process.env.WAIT || 22000)));
}

const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
console.log('saved', OUT);

const info = await evalJs(`JSON.stringify({msgs: document.querySelectorAll('.msg').length, err: document.querySelectorAll('.bubble-ai.error').length})`);
console.log(info.result.value);

ws.close();
