-- 推演 · Supabase 建表脚本（Netlify 部署版）
-- 用法：Supabase 控制台 → SQL Editor → 粘贴全部 → Run

create table if not exists users (
  id          text primary key,
  code        text unique,
  nickname    text default '',
  profile     jsonb default '{}'::jsonb,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);

create table if not exists sessions (
  id          text primary key,
  user_id     text not null references users(id) on delete cascade,
  title       text,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);

create table if not exists messages (
  id          bigserial primary key,
  session_id  text not null references sessions(id) on delete cascade,
  user_id     text not null,
  role        text not null,
  content     text,
  sources     jsonb default '[]'::jsonb,
  created_at  timestamptz default now()
);

create table if not exists memories (
  id          bigserial primary key,
  user_id     text not null references users(id) on delete cascade,
  session_id  text,
  kind        text,
  title       text,
  content     text,
  created_at  timestamptz default now()
);

-- 知识库增量：模型在对话中补充的新元素（单行表，整体覆盖）
create table if not exists kb_extra (
  id          int primary key default 1,
  data        jsonb default '{}'::jsonb,
  updated_at  timestamptz default now()
);

create index if not exists idx_messages_session on messages (session_id, id);
create index if not exists idx_sessions_user on sessions (user_id, updated_at desc);
create index if not exists idx_memories_user on memories (user_id, id desc);

-- 只允许服务端（service_role）访问；anon key 拿到也无用
alter table users    enable row level security;
alter table sessions enable row level security;
alter table messages enable row level security;
alter table memories enable row level security;
alter table kb_extra enable row level security;
