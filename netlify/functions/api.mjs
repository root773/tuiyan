/**
 * Netlify Function (v2, Node runtime)
 * 与本地 server.js 共用同一套 router —— 行为完全一致。
 *
 * 云端持久化：
 *  - 用户/会话/消息/记忆 → Supabase（lib/store.js 检测到 SUPABASE_URL 自动启用）
 *  - 知识库增量（模型补充的新元素） → Supabase kb_extra 单行表，冷启动恢复
 *  - 未配 Supabase 时全部降级为内存（重启即失，仅够试用）
 */
import { handleRequest } from '../../lib/router.js';
import { injectExtra, setExtraSink, getExtra } from '../../lib/kb.js';

let kbReady = null;

/** 把知识库增量接到 Supabase（每次冷启动加载一次，之后落盘走 sink） */
function initKB() {
  if (kbReady) return kbReady;
  kbReady = (async () => {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
    if (!url || !key) return; // 没配 Supabase：增量库仅存内存

    const base = url.replace(/\/$/, '');
    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    };

    try {
      // 冷启动：读取上次保存的增量
      const res = await fetch(`${base}/rest/v1/kb_extra?id=eq.1&select=data`, { headers });
      if (res.ok) {
        const rows = await res.json();
        if (rows?.[0]?.data && typeof rows[0].data === 'object') {
          injectExtra(rows[0].data);
        }
      }

      // 落盘：模型每次补库后整体覆盖单行（upsert，幂等）
      // 用 async + await：addElements 会等这里写完才继续，
      // 保证函数在响应返回前完成 Supabase 写入（serverless 里不 await 必丢）
      setExtraSink(async (data) => {
        try {
          const res = await fetch(`${base}/rest/v1/kb_extra?on_conflict=id`, {
            method: 'POST',
            headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
          });
          if (!res.ok) {
            const t = await res.text();
            console.warn('[知识库] Supabase 落盘失败：', res.status, t.slice(0, 200));
          }
        } catch (err) {
          console.warn('[知识库] Supabase 落盘异常：', err?.message || err);
        }
      });
    } catch {
      /* Supabase 不可达时静默降级为内存增量库 */
    }
  })();
  return kbReady;
}

export default async (request) => {
  await initKB();
  return handleRequest(request);
};

export const config = {
  path: '/api/*',
};
