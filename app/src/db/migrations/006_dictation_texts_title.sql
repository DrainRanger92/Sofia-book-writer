-- 006_dictation_texts_title.sql — название черновика (T-001).
--
-- Аддитивная и идемпотентная миграция: добавляет только nullable-колонку
-- `title`, существующие строки получают `null`, данные и индексы не меняются.
alter table dictation_texts add column if not exists title text;
