-- 0003 memory entries, records (structure without migrations), the ONE edges table, the outbox, the read log and the settings.
-- The KEYWORD INDEX is not a table here: it is a generated column and an index on each searchable table (entries, records, turns), so it is made by the database itself, cannot drift from the text, and
-- needs no job to keep it. Two kinds, on purpose (README.md says why): full text with the 'simple' configuration (whole words, no stemming, so it works the same for English, Hindi, Marathi and mixed
-- text) and trigrams (partial words and typos).
-- NO vector column and no vectors table: pgvector is not installed. Step 8 adds a numbered migration with the vectors table and the extension, after his OK.

-- A memory owner that names an agent or a template must name one that exists (a human is a CRM user, kept in the CRM).
create function require_memory_owner() returns trigger language plpgsql as $$
begin
  if new.owner_id like 'agent:%' and not exists (select 1 from agents where id = new.owner_id) then
    raise exception 'memory owner % is not an agent', new.owner_id using errcode = '23503';
  elsif new.owner_id like 'template:%' and not exists (select 1 from templates where id = new.owner_id) then
    raise exception 'memory owner % is not a template', new.owner_id using errcode = '23503';
  end if;
  return new;
end $$;

-- ENTRIES: one fact per entry, in an agent's, a template's or a human's memory. Never deleted or edited in place by the app: switched off with exactly ONE reason (decision 14).
create table entries (
  id            mem_id           primary key default ('mem:' || gen_random_uuid()::text),
  owner_id      memory_owner_id  not null,
  title         text             not null check (btrim(title) <> '' and length(title) <= 200),
  body          text             not null check (btrim(body) <> '' and length(body) <= 20000),
  tags          text[]           not null default '{}',
  pinned        boolean          not null default false,
  -- Only for a clearly temporary fact; nothing is switched off for age alone (decision 3).
  expires_at    timestamptz,
  kind          text             not null default 'fact' check (kind in ('fact', 'decision', 'commitment', 'episode', 'lesson', 'preference', 'instruction')),
  source_chat   chat_id          references chats (id) on delete set null,
  source_turn   turn_id          references turns (id) on delete set null,
  -- The word-for-word quote the distiller must find in the cited turn (step 9).
  quote         text,
  status        text             not null default 'active' check (status in ('active', 'disabled')),
  disabled_reason text           check (disabled_reason is null or disabled_reason in ('superseded', 'corrected', 'not-needed', 'expired', 'waiting-for-ok')),
  replaced_by   mem_id           references entries (id) on delete set null,
  audience      audience         not null default '{}',
  created_at    timestamptz      not null default now(),
  updated_at    timestamptz      not null default now(),
  -- Active means no reason; disabled means exactly one.
  check ((status = 'active') = (disabled_reason is null)),
  check (replaced_by is null or disabled_reason = 'superseded'),
  check (disabled_reason is distinct from 'expired' or expires_at is not null),
  check (replaced_by is null or replaced_by <> id),
  search        tsvector generated always as (to_tsvector('simple', title || ' ' || body)) stored
);
create index entries_owner_idx on entries (owner_id, status);
create index entries_pinned_idx on entries (owner_id) where pinned and status = 'active';
create index entries_expires_idx on entries (expires_at) where expires_at is not null and status = 'active';
create index entries_tags_idx on entries using gin (tags);
create index entries_search_idx on entries using gin (search);
create index entries_trgm_idx on entries using gin ((title || ' ' || body) gin_trgm_ops);
create trigger entries_id_permanent before update on entries for each row execute function forbid_id_change();
create trigger entries_touch        before update on entries for each row execute function touch_updated();
create trigger entries_owner_exists before insert or update of owner_id on entries for each row execute function require_memory_owner();

-- RECORDS: any kind of data, no migration (the shape of its fields is what is counted). A text form feeds the keyword index.
-- shape = the md5 of the sorted field names and their json types, made by the database (record_shape), never taken from the caller.
-- (A value that is not an object has no shape here: the table's own check then refuses it with a check violation, not a function error.)
create function record_shape(d jsonb) returns text language sql immutable as $$
  select case when jsonb_typeof(d) = 'object'
    then md5(coalesce((select string_agg(k || ':' || jsonb_typeof(d -> k), ',' order by k) from jsonb_object_keys(d) as k), ''))
    else '' end
$$;

create table records (
  id          rec_id          primary key default ('rec:' || gen_random_uuid()::text),
  owner_id    memory_owner_id not null,
  kind        text            not null check (kind ~ '^[a-z][a-z0-9_-]{0,59}$'),
  shape       text            not null,
  data        jsonb           not null check (jsonb_typeof(data) = 'object'),
  text_form   text            not null default '' check (length(text_form) <= 20000),
  status      text            not null default 'active' check (status in ('active', 'disabled')),
  disabled_reason text        check (disabled_reason is null or disabled_reason in ('superseded', 'corrected', 'not-needed', 'expired', 'waiting-for-ok')),
  audience    audience        not null default '{}',
  created_at  timestamptz     not null default now(),
  updated_at  timestamptz     not null default now(),
  check ((status = 'active') = (disabled_reason is null)),
  search      tsvector generated always as (to_tsvector('simple', text_form)) stored
);
create index records_owner_kind_idx on records (owner_id, kind, status);
create index records_shape_idx on records (kind, shape);
create index records_search_idx on records using gin (search);
create index records_trgm_idx on records using gin (text_form gin_trgm_ops);

-- SHAPES: every different set of fields seen for a kind, with a count. A shape that repeated enough gets a typed view and indexes later (promoted); no data moves.
create table shapes (
  kind       text        not null check (kind ~ '^[a-z][a-z0-9_-]{0,59}$'),
  shape      text        not null check (shape ~ '^[0-9a-f]{32}$'),
  fields     jsonb       not null check (jsonb_typeof(fields) = 'object'),
  seen       bigint      not null default 0 check (seen >= 0),
  first_seen timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  promoted   boolean     not null default false,
  primary key (kind, shape)
);

create function records_shape() returns trigger language plpgsql as $$
begin
  new.shape := record_shape(new.data);
  return new;
end $$;
create function records_count_shape() returns trigger language plpgsql as $$
begin
  insert into shapes (kind, shape, fields, seen)
    select new.kind, new.shape, (select coalesce(jsonb_object_agg(k, jsonb_typeof(new.data -> k)), '{}') from jsonb_object_keys(new.data) as k), 1
  on conflict (kind, shape) do update set seen = shapes.seen + 1, last_seen = now();
  return null;
end $$;
create trigger records_shape_set    before insert or update of data on records for each row execute function records_shape();
create trigger records_shape_count  after insert on records for each row execute function records_count_shape();
create trigger records_id_permanent before update on records for each row execute function forbid_id_change();
create trigger records_touch        before update on records for each row execute function touch_updated();
create trigger records_owner_exists before insert or update of owner_id on records for each row execute function require_memory_owner();

-- EDGES: the ONE table for every link (a record to a record, an entry to the turn it came from, a goal to a person...). It replaces a "links" table: `links` below is only a view of it.
create table edges (
  id         bigint generated always as identity primary key,
  from_id    typed_id    not null,
  to_id      typed_id    not null,
  relation   text        not null check (relation ~ '^[a-z][a-z0-9_-]{0,39}$'),
  -- An edge shows that two things are related, so it has its own audience (empty = nobody).
  audience   audience    not null default '{}',
  created_by actor_id,
  created_at timestamptz not null default now(),
  unique (from_id, to_id, relation),
  check (from_id <> to_id)
);
create index edges_to_idx on edges (to_id, relation);
create view links as select id, from_id, to_id, relation, audience, created_at from edges where from_id like 'rec:%' and to_id like 'rec:%';

-- OUTBOX: work for the background jobs (embedding, distilling, compiling), written in the same transaction as the change that needs it.
create table outbox (
  id          bigint generated always as identity primary key,
  topic       text        not null check (topic ~ '^[a-z][a-z0-9._-]{0,63}$'),
  subject     typed_id,
  payload     jsonb       not null default '{}' check (jsonb_typeof(payload) = 'object'),
  created_at  timestamptz not null default now(),
  available_at timestamptz not null default now(),
  attempts    integer     not null default 0 check (attempts >= 0),
  locked_until timestamptz,
  done_at     timestamptz,
  last_error  text        check (last_error is null or length(last_error) <= 500)
);
create index outbox_due_idx on outbox (available_at) where done_at is null;

-- READ LOG: who asked, what for, how many rows came back and how many were left out by the audience. NEVER the words of a query or a row.
create table read_log (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  asker_kind text        not null check (asker_kind in ('human', 'agent', 'system')),
  asker_id   actor_id,
  action     text        not null check (action in ('search', 'get', 'list', 'start-card', 'export')),
  target     typed_id,
  hits       integer     not null default 0 check (hits >= 0),
  denied     integer     not null default 0 check (denied >= 0),
  check ((asker_kind = 'system') = (asker_id is null))
);
create index read_log_at_idx on read_log (at desc);

-- SETTINGS: the store's own switches (secrets keep / redact / refuse, relays in a person's search, whose access applies when nobody typed ...), one row each, as json.
create table settings (
  key        text        primary key check (key ~ '^[a-z][a-z0-9._-]{0,63}$'),
  value      jsonb       not null,
  updated_at timestamptz not null default now(),
  updated_by actor_id
);
create trigger settings_touch before update on settings for each row execute function touch_updated();
