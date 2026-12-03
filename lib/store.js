/**
 * 存储适配器：同一套接口，多实现。
 *  - SupabaseStore：配了 SUPABASE_URL + SUPABASE_SERVICE_KEY 时启用（生产 / Netlify）
 *  - MemoryStore：内存兜底（本地快速跑，重启即失）
 * 本地开发若要落盘，server.js 会注入 FileStore（继承 MemoryStore + 写 JSON 文件）。
 *
 * 这个文件不依赖 node:*, 因此可在 Netlify Edge Functions 里直接运行。
 */

export function createStore() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
  if (url && key) return new SupabaseStore(url, key);
  return new MemoryStore();
}

const rid = (p = '') => p + Math.random().toString(36).slice(2, 12);
const now = () => new Date().toISOString();
const newCode = () => 'CY-' + Math.random().toString(36).slice(2, 7).toUpperCase();

/* ------------------------------------------------------------------ */

export class SupabaseStore {
  constructor(url, key) {
    this.url = url.replace(/\/$/, '');
    this.key = key;
  }

  get kind() {
    return 'supabase';
  }

  async req(path, { method = 'GET', body, prefer } = {}) {
    const headers = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      'Content-Type': 'application/json',
    };
    if (prefer) headers.Prefer = prefer;
    const res = await fetch(`${this.url}/rest/v1/${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`supabase ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  async ensureUser(id) {
    const rows = await this.req(`users?id=eq.${encodeURIComponent(id)}&select=*`);
    if (rows && rows.length) return rows[0];

    let code = newCode();
    for (let i = 0; i < 5; i++) {
      const dup = await this.req(`users?code=eq.${encodeURIComponent(code)}&select=id`);
      if (!dup || !dup.length) break;
      code = newCode();
    }
    const created = await this.req('users', {
      method: 'POST',
      body: { id, code, nickname: '', profile: {} },
      prefer: 'return=representation',
    });
    return created[0];
  }

  async getUser(id) {
    const rows = await this.req(`users?id=eq.${encodeURIComponent(id)}&select=*`);
    return rows?.[0] || null;
  }

  async findByCode(code) {
    const c = String(code || '').trim().toUpperCase();
    const rows = await this.req(`users?code=eq.${encodeURIComponent(c)}&select=*`);
    return rows?.[0] || null;
  }

  async updateProfile(id, profile) {
    await this.req(`users?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { profile, updated_at: now() },
    });
  }

  async updateUser(id, patch) {
    await this.req(`users?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
  }

  async createSession(userId, title) {
    const rows = await this.req('sessions', {
      method: 'POST',
      body: { id: rid('s_'), user_id: userId, title: title || '新的推演' },
      prefer: 'return=representation',
    });
    return rows[0];
  }

  async listSessions(userId, limit = 30) {
    return this.req(
      `sessions?user_id=eq.${encodeURIComponent(userId)}&select=*&order=updated_at.desc&limit=${limit}`
    );
  }

  async getSession(id) {
    const rows = await this.req(`sessions?id=eq.${encodeURIComponent(id)}&select=*`);
    return rows?.[0] || null;
  }

  async touchSession(id, title) {
    const patch = { updated_at: now() };
    if (title) patch.title = title;
    await this.req(`sessions?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
  }

  async getMessages(sessionId, limit = 200) {
    return this.req(
      `messages?session_id=eq.${encodeURIComponent(sessionId)}&select=*&order=id.asc&limit=${limit}`
    );
  }

  async addMessage({ sessionId, userId, role, content, sources }) {
    const rows = await this.req('messages', {
      method: 'POST',
      body: { session_id: sessionId, user_id: userId, role, content, sources: sources || [] },
      prefer: 'return=representation',
    });
    return rows[0];
  }

  async listMemories(userId, limit = 40) {
    return this.req(
      `memories?user_id=eq.${encodeURIComponent(userId)}&select=*&order=id.desc&limit=${limit}`
    );
  }

  async addMemory({ userId, sessionId, kind, title, content }) {
    await this.req('memories', {
      method: 'POST',
      body: { user_id: userId, session_id: sessionId, kind, title, content },
    });
  }

  async pruneMemories(userId, keep = 60) {
    const all = await this.listMemories(userId, 200);
    if (!all || all.length <= keep) return;
    const cutoff = all[keep - 1].id;
    await this.req(`memories?user_id=eq.${encodeURIComponent(userId)}&id=lt.${cutoff}`, {
      method: 'DELETE',
    });
  }

  /** 导出：这台设备上这个人的全部数据（对应本地版 dumpUser） */
  async dumpUser(userId) {
    const user = await this.getUser(userId);
    if (!user) return null;
    const sessions = await this.listSessions(userId, 300);
    const messages = [];
    for (const s of sessions) {
      const ms = await this.getMessages(s.id, 500);
      messages.push(...ms);
    }
    const memories = await this.listMemories(userId, 200);
    return {
      code: user.code,
      profile: user.profile || {},
      sessions,
      messages,
      memories,
    };
  }

  /** 导入：合并进当前用户，已有的跳过（对应本地版 importUser） */
  async importUser(userId, payload) {
    const user = await this.ensureUser(userId);
    const added = { sessions: 0, messages: 0, memories: 0 };

    // 档案：备份与本机合并，本机已有的值优先
    if (payload.profile && typeof payload.profile === 'object') {
      await this.updateProfile(userId, { ...payload.profile, ...(user.profile || {}) });
    }

    // 会话：id 冲突时（被其他用户占用）另起新 id
    const sessMap = new Map();
    const mySessions = new Set((await this.listSessions(userId, 500)).map((s) => s.id));
    for (const s of payload.sessions || []) {
      if (!s?.id) continue;
      if (mySessions.has(s.id)) {
        sessMap.set(s.id, s.id);
        continue;
      }
      const taken = await this.getSession(s.id);
      const id = taken ? rid('s_') : s.id;
      await this.req('sessions', {
        method: 'POST',
        body: {
          id,
          user_id: userId,
          title: String(s.title || '未命名').slice(0, 40),
          created_at: s.created_at || now(),
          updated_at: s.updated_at || s.created_at || now(),
        },
      });
      sessMap.set(s.id, id);
      added.sessions++;
    }

    // 消息：新导入的会话整体搬入；已存在的会话跳过（视为已同步）
    for (const m of payload.messages || []) {
      const sid = sessMap.get(m.session_id);
      if (!sid || sid === m.session_id || !m?.content) continue;
      await this.req('messages', {
        method: 'POST',
        body: {
          session_id: sid,
          user_id: userId,
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content).slice(0, 20000),
          sources: Array.isArray(m.sources) ? m.sources.slice(0, 10) : [],
          created_at: m.created_at || now(),
        },
      });
      added.messages++;
    }

    // 记忆：按内容前 20 字去重后插入
    const seenMem = new Set(
      (await this.listMemories(userId, 200)).map((m) => String(m.content || '').slice(0, 20))
    );
    for (const m of payload.memories || []) {
      if (!m?.content) continue;
      const key = String(m.content).slice(0, 20);
      if (seenMem.has(key)) continue;
      seenMem.add(key);
      await this.req('memories', {
        method: 'POST',
        body: {
          user_id: userId,
          session_id: null,
          kind: String(m.kind || 'note').slice(0, 12),
          title: String(m.title || '').slice(0, 20),
          content: String(m.content).slice(0, 120),
          created_at: m.created_at || now(),
        },
      });
      added.memories++;
    }

    return added;
  }
}

/* ------------------------------------------------------------------ */

export class MemoryStore {
  constructor(seed) {
    this.db = seed || { users: [], sessions: [], messages: [], memories: [], seq: 1 };
  }

  get kind() {
    return 'memory';
  }

  persist() {}

  async ensureUser(id) {
    const db = this.db;
    let u = db.users.find((x) => x.id === id);
    if (u) return u;
    u = { id, code: newCode(), nickname: '', profile: {}, created_at: now(), updated_at: now() };
    db.users.push(u);
    this.persist();
    return u;
  }

  async getUser(id) {
    return this.db.users.find((x) => x.id === id) || null;
  }

  async findByCode(code) {
    const c = String(code || '').trim().toUpperCase();
    return this.db.users.find((x) => x.code === c) || null;
  }

  async updateProfile(id, profile) {
    const u = this.db.users.find((x) => x.id === id);
    if (u) {
      u.profile = profile;
      u.updated_at = now();
      this.persist();
    }
  }

  async updateUser(id, patch) {
    const u = this.db.users.find((x) => x.id === id);
    if (u) {
      Object.assign(u, patch);
      this.persist();
    }
  }

  async createSession(userId, title) {
    const s = {
      id: rid('s_'),
      user_id: userId,
      title: title || '新的推演',
      created_at: now(),
      updated_at: now(),
    };
    this.db.sessions.push(s);
    this.persist();
    return s;
  }

  async listSessions(userId, limit = 30) {
    return this.db.sessions
      .filter((s) => s.user_id === userId)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
      .slice(0, limit);
  }

  async getSession(id) {
    return this.db.sessions.find((s) => s.id === id) || null;
  }

  async touchSession(id, title) {
    const s = this.db.sessions.find((x) => x.id === id);
    if (s) {
      s.updated_at = now();
      if (title) s.title = title;
      this.persist();
    }
  }

  async getMessages(sessionId, limit = 200) {
    return this.db.messages.filter((m) => m.session_id === sessionId).slice(-limit);
  }

  async addMessage({ sessionId, userId, role, content, sources }) {
    const m = {
      id: this.db.seq++,
      session_id: sessionId,
      user_id: userId,
      role,
      content,
      sources: sources || [],
      created_at: now(),
    };
    this.db.messages.push(m);
    this.persist();
    return m;
  }

  async listMemories(userId, limit = 40) {
    return this.db.memories
      .filter((m) => m.user_id === userId)
      .sort((a, b) => b.id - a.id)
      .slice(0, limit);
  }

  async addMemory({ userId, sessionId, kind, title, content }) {
    this.db.memories.push({
      id: this.db.seq++,
      user_id: userId,
      session_id: sessionId,
      kind,
      title,
      content,
      created_at: now(),
    });
    this.persist();
  }

  async pruneMemories(userId, keep = 60) {
    const mine = this.db.memories.filter((m) => m.user_id === userId).sort((a, b) => b.id - a.id);
    if (mine.length <= keep) return;
    const drop = new Set(mine.slice(keep).map((m) => m.id));
    this.db.memories = this.db.memories.filter((m) => !drop.has(m.id));
    this.persist();
  }

  /** 导出：只导出这台设备上这个人的全部数据 */
  async dumpUser(userId) {
    const user = this.db.users.find((u) => u.id === userId);
    if (!user) return null;
    const sessions = this.db.sessions.filter((s) => s.user_id === userId);
    const ids = new Set(sessions.map((s) => s.id));
    return {
      code: user.code,
      profile: user.profile || {},
      sessions,
      messages: this.db.messages.filter((m) => ids.has(m.session_id)),
      memories: this.db.memories.filter((m) => m.user_id === userId),
    };
  }

  /** 导入：合并进当前用户，已存在的跳过，返回新增条数 */
  async importUser(userId, payload) {
    const db = this.db;
    const user = db.users.find((u) => u.id === userId);
    if (!user) return { sessions: 0, messages: 0, memories: 0 };

    // 档案：备份与本机合并，本机已有的值优先（避免覆盖当前正在用的结论）
    if (payload.profile && typeof payload.profile === 'object') {
      user.profile = { ...payload.profile, ...(user.profile || {}) };
    }

    const sessMap = new Map();
    let nSess = 0;
    for (const s of payload.sessions || []) {
      if (!s?.id) continue;
      const exist = db.sessions.find((x) => x.id === s.id);
      if (exist && exist.user_id === userId) {
        sessMap.set(s.id, exist.id);
        continue;
      }
      const copy = {
        // id 被别人占用（同机多用户）时另起一个，避免串数据
        id: exist ? rid('s_') : s.id,
        user_id: userId,
        title: String(s.title || '未命名').slice(0, 40),
        created_at: s.created_at || now(),
        updated_at: s.updated_at || s.created_at || now(),
      };
      db.sessions.push(copy);
      sessMap.set(s.id, copy.id);
      nSess++;
    }

    const seenMsg = new Set(
      db.messages
        .filter((m) => m.user_id === userId)
        .map((m) => `${m.role}|${String(m.content || '').slice(0, 40)}`)
    );
    let nMsg = 0;
    for (const m of payload.messages || []) {
      const sid = sessMap.get(m.session_id) || (db.sessions.find((s) => s.id === m.session_id && s.user_id === userId)?.id);
      if (!sid || !m?.content) continue;
      const key = `${m.role}|${String(m.content).slice(0, 40)}`;
      if (seenMsg.has(key)) continue;
      seenMsg.add(key);
      db.messages.push({
        id: db.seq++,
        session_id: sid,
        user_id: userId,
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content).slice(0, 20000),
        sources: Array.isArray(m.sources) ? m.sources.slice(0, 10) : [],
        created_at: m.created_at || now(),
      });
      nMsg++;
    }

    const seenMem = new Set(
      db.memories.filter((m) => m.user_id === userId).map((m) => String(m.content || '').slice(0, 20))
    );
    let nMem = 0;
    for (const m of payload.memories || []) {
      if (!m?.content) continue;
      const key = String(m.content).slice(0, 20);
      if (seenMem.has(key)) continue;
      seenMem.add(key);
      db.memories.push({
        id: db.seq++,
        user_id: userId,
        session_id: null,
        kind: String(m.kind || 'note').slice(0, 12),
        title: String(m.title || '').slice(0, 20),
        content: String(m.content).slice(0, 120),
        created_at: m.created_at || now(),
      });
      nMem++;
    }

    this.persist();
    return { sessions: nSess, messages: nMsg, memories: nMem };
  }
}
