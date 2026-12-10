/**
 * 本地开发服务器：静态文件 + /api/*（与 Netlify 上跑的完全同一套 router）
 * 启动： node server.js   →  http://localhost:8787
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, '.data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PORT = Number(process.env.PORT || 8787);

/* --- 简易 .env 读取（必须在任何业务模块加载前完成） --- */
try {
  const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  for (const line of env.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch {
  /* 没有 .env 就用默认值 */
}

const { handleRequest, injectStore } = await import('./lib/router.js');
const { MemoryStore } = await import('./lib/store.js');

/* --- 落盘版 store --- */
class FileStore extends MemoryStore {
  constructor() {
    let seed = null;
    try {
      seed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch {
      seed = null;
    }
    super(seed);
  }

  get kind() {
    return 'file';
  }

  persist() {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
    fs.writeFileSync(DB_FILE, JSON.stringify(this.db, null, 1), 'utf8');
  }
}

injectStore(new FileStore());

/* --- 增量知识库：模型在对话中补充的元素，独立于 Excel 编译的基础库 --- */
const EXTRA_KB_FILE = path.join(DATA_DIR, 'kb-extra.json');
{
  const kb = await import('./lib/kb.js');
  let seed = null;
  try {
    seed = JSON.parse(fs.readFileSync(EXTRA_KB_FILE, 'utf8'));
  } catch {
    seed = null;
  }
  kb.injectExtra(seed);
  kb.setExtraSink((data) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(EXTRA_KB_FILE, JSON.stringify(data, null, 1), 'utf8');
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

/* --- 每天首次启动时留一份自动备份，防止误删 / 写坏 --- */
function autoBackup() {
  try {
    if (!fs.existsSync(DB_FILE)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const target = path.join(BACKUP_DIR, `db-${day}.json`);
    if (!fs.existsSync(target)) fs.copyFileSync(DB_FILE, target);

    const files = fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort();
    while (files.length > 14) fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
  } catch (e) {
    console.warn('  [备份] 跳过：', e.message);
  }
}

function lanAddress() {
  const nets = os.networkInterfaces();
  const skip = /vEthernet|VMware|VirtualBox|Loopback|WSL|Hyper-V|TAP|Tailscale|ZeroTier|Bluetooth|虚拟/i;
  const cands = [];

  for (const [name, list] of Object.entries(nets)) {
    if (skip.test(name)) continue;
    for (const net of list || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (net.address.startsWith('169.254.')) continue;
      cands.push(net.address);
    }
  }

  return (
    cands.find((a) => a.startsWith('192.168.')) ||
    cands.find((a) => a.startsWith('10.')) ||
    cands.find((a) => /^172\.(1[6-9]|2\d|3[01])\./.test(a)) ||
    cands[0] ||
    null
  );
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {
    /* 打不开就算了，用户手动访问也行 */
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname.startsWith('/api/')) {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;

      const request = new Request(url.toString(), {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      });

      const response = await handleRequest(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));

      if (response.body) {
        const reader = response.body.getReader();
        const pump = async () => {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) {
              await new Promise((r) => res.once('drain', r));
            }
          }
          res.end();
        };
        await pump();
      } else {
        res.end(await response.text());
      }
    } catch (err) {
      console.error('[server]', err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
    return;
  }

  // 静态文件
  let filePath = path.join(PUBLIC, decodeURIComponent(url.pathname));
  if (url.pathname === '/' || !path.extname(filePath)) filePath = path.join(PUBLIC, 'index.html');

  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

let port = PORT;

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && port < PORT + 10) {
    console.log(`  端口 ${port} 被占用，换到 ${port + 1} …`);
    port += 1;
    setTimeout(() => server.listen(port), 120);
  } else {
    console.error('\n  启动失败：', err.message, '\n');
    process.exit(1);
  }
});

server.on('listening', () => {
  autoBackup();

  const local = `http://localhost:${port}`;
  const lan = lanAddress();
  const keyOk = Boolean(process.env.DEEPSEEK_API_KEY || process.env.ZHIPU_API_KEY);

  console.log('');
  console.log('  推演 · 已启动');
  console.log('  ─────────────────────────────────');
  console.log(`  本机   ${local}`);
  if (lan) console.log(`  手机   http://${lan}:${port}   （同一 Wi-Fi）`);
  console.log(`  数据   ${DB_FILE}`);
  console.log(`  模型   ${process.env.MODEL_FAST || 'deepseek-chat'} / ${process.env.MODEL_DEEP || 'deepseek-reasoner'}`);
  console.log(`  Key    ${keyOk ? '已配置' : '❌ 缺少 DEEPSEEK_API_KEY（检查 .env）'}`);
  console.log('  ─────────────────────────────────');
  console.log('  关闭这个窗口即停止服务。数据已自动保存。');
  console.log('');

  if (process.env.OPEN_BROWSER === '1') openBrowser(local);
});

server.listen(port);
