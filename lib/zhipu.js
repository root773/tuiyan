// DeepSeek OpenAI-compatible API
// 文件名沿用 zhipu.js（历史 import 兼容），实际后端已切换为 DeepSeek。
const BASE = process.env.DEEPSEEK_BASE || 'https://api.deepseek.com';

/** 用 getter 惰性读取，避免模块加载早于 .env 注入 */
export const MODELS = {
  get fast() {
    return process.env.MODEL_FAST || 'deepseek-chat';
  },
  get deep() {
    return process.env.MODEL_DEEP || 'deepseek-reasoner';
  },
  get utility() {
    return process.env.MODEL_UTILITY || 'deepseek-chat';
  },
};

function authHeader() {
  // 迁移期兼容：优先 DEEPSEEK_API_KEY，回退旧名 ZHIPU_API_KEY
  const key = process.env.DEEPSEEK_API_KEY || process.env.ZHIPU_API_KEY;
  if (!key) throw new Error('服务端未配置 DEEPSEEK_API_KEY');
  return { Authorization: `Bearer ${key}` };
}

/**
 * 联网搜索：DeepSeek 不提供 /web_search 接口。
 * 保持同样签名，统一返回空数组——前端因此不会显示来源卡片，其余流程不受影响。
 */
export async function webSearch() {
  return [];
}

/** 非流式调用（用于记忆抽取这类后台任务） */
export async function chatOnce({ model, messages, temperature = 0.6, maxTokens = 1200, jsonMode = false }) {
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { ...authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`chat ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json();
  const msg = data.choices?.[0]?.message || {};
  return { content: msg.content || '', reasoning: msg.reasoning_content || '', usage: data.usage };
}

/**
 * 流式调用，产出 SSE 文本块。
 * 返回一个 async generator，yield 纯文本增量。
 * 深度模型（deepseek-reasoner）会把思考放在 delta.reasoning_content，
 * 这里只对外输出 delta.content，思考过程不外显。
 */
export async function* chatStream({ model, messages, temperature = 0.7, maxTokens = 2000 }) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { ...authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
    }),
    signal: AbortSignal.timeout(120_000),
  });

  if (!res.ok) {
    const t = await res.text();
    throw new Error(`stream ${res.status}: ${t.slice(0, 300)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const obj = JSON.parse(payload);
        const delta = obj.choices?.[0]?.delta;
        if (delta?.content) yield delta.content;
      } catch {
        /* 忽略半包 */
      }
    }
  }
}
