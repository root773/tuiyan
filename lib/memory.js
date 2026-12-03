import { chatOnce, MODELS } from './zhipu.js';

const PROFILE_SCHEMA = `{
  "summary": "一句话用户画像：他在做什么、卡在哪（≤40字）",
  "projects": [
    { "name": "项目/想法名", "stage": "想法期|验证期|已上线", "target": "目标用户", "hypothesis": "核心假设", "verdict": "当前判断（成立/存疑/不成立 + 一句理由）", "nextStep": "下一步要验证什么" }
  ],
  "stances": ["用户明确坚持或明确排斥的观点，每条≤30字"],
  "openQuestions": ["尚未解决的关键问题，每条≤25字"]
}`;

/**
 * 从最近对话里抽取「值得长期记住」的信息，增量更新用户档案。
 * 用便宜快模型跑，失败不影响主流程。
 */
export async function extractMemory({ prevProfile, messages, recentMemories = [] }) {
  if (!messages || messages.length < 2) return null;

  const transcript = messages
    .slice(-14)
    .map((m) => `${m.role === 'user' ? '用户' : '你'}：${String(m.content || '').slice(0, 600)}`)
    .join('\n');

  const known = recentMemories
    .slice(0, 12)
    .map((m) => `- ${m.title ? m.title + '：' : ''}${m.content}`)
    .join('\n');

  const system = `你在维护一个创业教练的长期记忆库。你的唯一任务：从对话中抽取"下次对话还用得上"的信息。

判断标准：
- 记住：用户在做什么项目、目标用户、核心假设、被推翻或确认的判断、他明确坚持/排斥的立场、尚未解决的问题。
- 不记：寒暄、方法论讲解、模型自己的分析过程、一次性的措辞。

铁律：
1. 在旧档案基础上**增量更新**，仍然有效的旧信息必须保留，不要丢失。
2. 用户改口或推翻旧结论时，以新结论覆盖旧结论。
3. **去重**：如果新信息与"已有记忆条目"表达同一件事，不要重复输出；只有实质新增才输出。
4. 档案要收敛：projects 最多 2 个；stances 最多 4 条且各说一个不同角度（同类合并成一句）；openQuestions 最多 4 条，被回答过的就删掉。
5. 措辞精炼，不要写成段落。
6. 只输出 JSON，不要任何解释。

输出格式：
{
  "changed": true/false（这次对话有没有产生值得记的新信息）,
  "profile": ${PROFILE_SCHEMA},
  "memories": [{ "kind": "project|decision|insight|question", "title": "≤8字", "content": "≤45字" }]
}

memories 只输出本次**新增且不重复**的 0-2 条，没有就给空数组。`;

  const user = `旧档案：
${JSON.stringify(prevProfile || {}, null, 1)}

已有记忆条目（不要重复这些内容）：
${known || '（暂无）'}

最近对话：
${transcript}`;

  const out = await chatOnce({
    model: MODELS.utility,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.2,
    maxTokens: 1000,
    jsonMode: true,
  });

  const text = String(out.content || '').trim();
  const jsonText = text.replace(/^```json\s*/i, '').replace(/```$/, '').trim();
  try {
    const parsed = JSON.parse(jsonText);
    return {
      changed: !!parsed.changed,
      profile: parsed.profile && typeof parsed.profile === 'object' ? parsed.profile : null,
      memories: Array.isArray(parsed.memories) ? parsed.memories.slice(0, 2) : [],
    };
  } catch {
    return null;
  }
}
