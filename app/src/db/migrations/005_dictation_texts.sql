-- 005_dictation_texts.sql — не подтверждённые голосовые тексты и черновики
-- (specs/007-dictation-drafts/plan.md §3).
--
-- Аддитивная и идемпотентная миграция: создаёт только новую таблицу и индексы,
-- существующие таблицы и данные не меняет. TTL/expires_at у таблицы нет:
-- запись живёт до подтверждения или мягкого удаления, а retention-очистка
-- аудио и api_requests её не затрагивает.
create table if not exists dictation_texts (
  id uuid primary key,
  owner_id uuid not null references authors (id) on delete cascade,
  target_book_id uuid references books (id) on delete set null,
  target_chapter_id uuid references chapters (id) on delete set null,
  raw_text text not null,
  formatted_text text,
  state text not null default 'unconfirmed'
    check (state in ('unconfirmed', 'draft')),
  format_status text not null default 'idle'
    check (format_status in ('idle', 'queued', 'running', 'ready', 'failed')),
  format_attempts int not null default 0,
  format_requested_at timestamptz,
  format_started_at timestamptz,
  format_finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  confirmed_at timestamptz,
  confirmed_chapter_id uuid,
  -- Явный `is null` сохраняет семантику Postgres (NULL проходит CHECK) и
  -- одинаково работает в pg-mem, который иначе считает NULL нарушением.
  confirmed_variant text
    check (confirmed_variant is null or confirmed_variant in ('raw', 'formatted')),
  confirmed_added_words int,
  deleted_at timestamptz
);
create index if not exists dictation_texts_owner_created_idx
  on dictation_texts (owner_id, created_at desc);
create index if not exists dictation_texts_format_status_idx
  on dictation_texts (format_status, format_requested_at);
