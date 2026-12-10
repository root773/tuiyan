# 推演 · Netlify 部署版

一个用来推敲创业想法的对话工具。判断底座是《需求 / 情绪 / 特质》知识库（39 需求 / 33 情绪 / 103 特质，模型会在对话中自动补充新元素）。

这个文件夹是**云端部署版**：前端 + Netlify Functions 后端 + Supabase 数据库。本地版在 `../推演-本地版/`，两者共用同一套对话逻辑（`lib/router.js`）。

```
推演-Netlify/
├── public/                  前端（Netlify 直接托管）
├── lib/                     共用业务逻辑（router / kb / prompt / store / memory / zhipu）
├── netlify/functions/api.mjs   API 入口（/api/* → lib/router.js）
├── netlify.toml             Netlify 配置
├── supabase-schema.sql      Supabase 建表脚本（部署前跑一次）
├── server.js                本地调试服务器（npm run dev）
├── scripts/build-kb.py      改 Excel 后重建知识库
└── 需求及情绪及特质.xlsx      知识库源表
```

---

## 部署步骤（约 15 分钟）

### 第 1 步：建 Supabase 数据库

1. [supabase.com](https://supabase.com) 注册并新建一个项目（免费档够用）。
2. 项目建好后，左侧 **SQL Editor** → 粘贴 `supabase-schema.sql` 全部内容 → **Run**。会建出 5 张表：users / sessions / messages / memories / kb_extra。
3. 左侧 **Project Settings → API**，记下两个值：
   - **Project URL**（形如 `https://xxxx.supabase.co`）
   - **service_role 密钥**（Settings → API → Service role secret，注意不是 anon）

### 第 2 步：推上 GitHub 并接入 Netlify

1. 把这个文件夹推到一个 GitHub 仓库（`.gitignore` 已排除 `.env`，密钥不会上传）。
2. [netlify.com](https://netlify.com) → **Add new site → Import an existing project** → 选这个仓库。
3. 构建配置留空即可（`netlify.toml` 已写好：前端 `public/`，函数 `netlify/functions`）。

### 第 3 步：配置环境变量

Netlify 站点 → **Site configuration → Environment variables**，添加：

| 变量 | 值 | 必填 |
|---|---|---|
| `DEEPSEEK_API_KEY` | DeepSeek API Key | ✅ |
| `MODEL_FAST` | `deepseek-chat` | 建议 |
| `MODEL_DEEP` | `deepseek-reasoner` | 建议 |
| `MODEL_UTILITY` | `deepseek-chat` | 建议 |
| `SUPABASE_URL` | 第 1 步的 Project URL | ✅ |
| `SUPABASE_SERVICE_KEY` | 第 1 步的 service_role 密钥 | ✅ |

配置后 **Deploys → Trigger deploy** 重新部署一次让变量生效。

### 第 4 步：验证

打开 Netlify 分配的网址，检查：
- 页面正常打开，抽屉里「知识库」显示 39/33/103；
- 发一条消息能流式回复；
- `/api/health` 返回 `{"ok":true,"storage":"supabase"}`（storage 必须是 supabase，memory 说明环境变量没配对）。

---

## 数据在哪

| 数据 | 存储位置 | 说明 |
|---|---|---|
| 用户 / 会话 / 消息 / 记忆 | Supabase 表 | 跨设备、跨会话持久 |
| 长期记忆 profile | `users.profile` | 随对话自动抽取更新 |
| 知识库增量（模型补的新元素） | `kb_extra` 单行表 | 冷启动自动恢复，补库后自动保存 |
| 记忆码 CY-XXXXX | `users.code` | 换设备输入记忆码即可恢复 |

**本地数据迁移**：本地版里「抽屉 → 数据 → 导出备份」得到 JSON，到云端版「恢复备份」粘贴/上传即可——会话、记忆、知识库增量全部合并进云端库。

---

## 本地调试

```bash
cp .env.example .env   # 填入真实 Key
npm run dev            # http://localhost:8787
```

本地跑的是同一套 router 和函数代码，数据落在本地 `.data/`（git 已忽略）。

## 重建知识库

改了 Excel 后：`npm run build:kb`（或 `python scripts/build-kb.py`），重新编译 `lib/data/kb-data.js`，git push 触发重新部署即可。模型补充的增量存在 Supabase 里，重建基础库不会丢。

---

## 已知限制

- **60 秒上限**：Netlify Functions 流式响应最长 60 秒且不可配置。快答模式（deepseek-chat）通常 10-30 秒没问题；**深度模式（deepseek-reasoner）带思考链、长输出可能被截断**，截断时表现是回复到一半停止。
- **联网搜索**：DeepSeek API 不提供联网搜索接口，已降级为不返回来源卡片；知识库匹配与创意生成不受影响。
- **冷启动**：函数闲置后首次请求会慢 1-2 秒（加载模块 + 恢复知识库增量）。
- **service_role 密钥只在服务端**（Netlify Function）里使用，不会下发到浏览器；所有表启用了 RLS，anon key 拿到也读不出数据。
