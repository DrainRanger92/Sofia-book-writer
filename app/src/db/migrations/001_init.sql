-- 001_init.sql — начальная схема Sofia-book-writer (specs/002-mvp/plan.md §4).
-- Идентификаторы UUID генерирует приложение; расширения Postgres не нужны.
-- В файле нет секретов, реальных данных и данных конкретного окружения.

-- Авторы: один автор = один Telegram-пользователь.
create table if not exists authors (
  id uuid primary key,
  telegram_id bigint not null unique,
  username text,
  first_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Книги. owner_id — единственный источник владельца для всей ветки данных.
create table if not exists books (
  id uuid primary key,
  owner_id uuid not null references authors (id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists books_owner_id_idx on books (owner_id);

-- Главы. Канонический текст главы — chapters.text (fragments — журнал источников).
create table if not exists chapters (
  id uuid primary key,
  book_id uuid not null references books (id) on delete cascade,
  title text not null,
  position int not null,
  text text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists chapters_book_position_idx on chapters (book_id, position);

-- Активная книга автора: ровно одна на автора (первичный ключ), сбрасывается каскадом.
create table if not exists author_settings (
  author_id uuid primary key references authors (id) on delete cascade,
  active_book_id uuid references books (id) on delete set null
);

-- Активная глава книги: ровно одна на книгу, сбрасывается каскадом.
create table if not exists book_settings (
  book_id uuid primary key references books (id) on delete cascade,
  active_chapter_id uuid references chapters (id) on delete set null
);

-- Исходное аудио: принадлежит автору, живёт до expires_at (TTL 24 ч).
create table if not exists audio_files (
  id uuid primary key,
  author_id uuid not null references authors (id) on delete cascade,
  telegram_file_id text,
  path text not null,
  mime_type text,
  duration_sec int not null check (duration_sec between 0 and 600),
  size_bytes bigint,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  deleted_at timestamptz
);
create index if not exists audio_files_expires_at_idx on audio_files (expires_at);

-- Журнал фрагментов главы (append-only): голос или текст.
create table if not exists fragments (
  id uuid primary key,
  chapter_id uuid not null references chapters (id) on delete cascade,
  source text not null check (source in ('voice', 'text')),
  text text not null,
  asr_model text,
  audio_file_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists fragments_chapter_id_idx on fragments (chapter_id);

-- Правки главы: снимки before/after и base_hash для отмены и защиты от гонок.
create table if not exists edits (
  id uuid primary key,
  chapter_id uuid not null references chapters (id) on delete cascade,
  author_id uuid not null references authors (id) on delete cascade,
  instruction text not null,
  plan jsonb not null,
  status text not null check (status in ('proposed', 'applied', 'rejected', 'undone')),
  before_text text not null,
  after_text text,
  base_hash text not null,
  created_at timestamptz not null default now(),
  applied_at timestamptz,
  undone_at timestamptz
);
create index if not exists edits_chapter_created_idx on edits (chapter_id, created_at desc);

-- Отложенные расшифровки: временно хранят текст до решения автора.
create table if not exists pending_dictations (
  id uuid primary key,
  author_id uuid not null references authors (id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz
);
create index if not exists pending_dictations_author_idx on pending_dictations (author_id, consumed_at);

-- Метрики диктовок: asr_ms/llm_ms/total_ms для отчёта p50/p95.
create table if not exists dictation_runs (
  id uuid primary key,
  author_id uuid not null references authors (id) on delete cascade,
  audio_file_id uuid,
  asr_ms int,
  llm_ms int,
  total_ms int,
  status text not null,
  created_at timestamptz not null default now()
);
create index if not exists dictation_runs_created_at_idx on dictation_runs (created_at);

-- Версии применённых миграций. Таблицу создаёт и раннер, поэтому она есть
-- даже если 001_init.sql упал до этой строки.
create table if not exists schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
);
