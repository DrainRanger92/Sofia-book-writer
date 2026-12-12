-- 003_api_requests.sql — идемпотентность HTTP API TMA (specs/003-tma/plan.md §8).
-- Ключ приходит от клиента (UUID) в заголовке `Idempotency-Key`. Строка с
-- первичным ключом `(author_id, request_id)` резервируется на время операции:
-- `status = 0` — операция выполняется, иначе это сохранённый HTTP-статус
-- готового ответа в `response`. `expires_at = now + 24 ч`; часовая очистка
-- удаляет истёкшие строки. Ответ — те же данные автора в его БД: в логи он не
-- попадает и удаляется по TTL вместе с ключом.
create table if not exists api_requests (
  author_id uuid not null references authors (id) on delete cascade,
  request_id uuid not null,
  route text not null,
  status int not null default 0,
  response jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (author_id, request_id)
);
create index if not exists api_requests_expires_at_idx on api_requests (expires_at);
