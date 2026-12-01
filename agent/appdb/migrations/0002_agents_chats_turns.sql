-- 0002 agents, templates, chats and turns (TRIAD-A: an agent is an instance of a template; a chat has exactly ONE agent; a turn is saved in the AGENT's memory, whoever types).
-- Nothing writes here yet (steps 2 and 3 do): these are the tables and their rules.

create table templates (
  id         template_id primary key,
  name       text        not null check (btrim(name) <> '' and length(name) <= 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table agents (
  id          agent_id    primary key,
  name        text        not null check (btrim(name) <> '' and length(name) <= 80),
  -- decision 20: an agent is an instance of a template (null: an agent of its own).
  template_id template_id references templates (id) on delete restrict,
  status      text        not null default 'active' check (status in ('active', 'disabled')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index agents_template_idx on agents (template_id) where template_id is not null;

-- Every chat has exactly ONE agent (required), and sits on one floor (the floor is kept in floors.json: its id is text here).
create table chats (
  id         chat_id     primary key,
  agent_id   agent_id    not null references agents (id) on delete restrict,
  floor      text        check (floor is null or (btrim(floor) <> '' and length(floor) <= 128)),
  state      text        not null default 'open' check (state in ('open', 'idle', 'closed')),
  pc         text        check (pc is null or length(pc) <= 128),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index chats_agent_idx on chats (agent_id);

-- "Where it is used": not stored, built from the chats, so it cannot drift. The chat count of an agent is the length of its list.
create view agent_chat_counts as
  select a.id as agent_id, count(c.id)::int as chats
  from agents a left join chats c on c.agent_id = a.id
  group by a.id;

-- A turn: a person speaks and the agent answers, saved as ONE unit in the AGENT's memory (decision 6).
create table turns (
  id           turn_id     primary key default ('turn:' || gen_random_uuid()::text),
  agent_id     agent_id    not null references agents (id) on delete restrict,
  chat_id      chat_id     not null references chats (id) on delete restrict,
  said_by      actor_id    not null,
  via          text        not null check (via ~ '^[a-z][a-z0-9_-]{0,39}$'),
  on_behalf_of actor_id,
  caused_by    turn_id     references turns (id) on delete set null,
  asked        text        not null default '',
  answered     text        not null default '',
  tools        jsonb       not null default '[]' check (jsonb_typeof(tools) = 'array'),
  started_at   timestamptz not null,
  ended_at     timestamptz,
  model        text        check (model is null or length(model) <= 80),
  cost_usd     numeric(12, 6) check (cost_usd is null or cost_usd >= 0),
  -- A pointer into the raw log (a file and where in it); never the log itself.
  raw_ref      jsonb       check (raw_ref is null or jsonb_typeof(raw_ref) = 'object'),
  -- Who may read it. Empty = nobody.
  audience     audience    not null default '{}',
  -- A message one chat sent to another (decision 22): marked, so a person's search can leave it out.
  relay        boolean     not null default false,
  created_at   timestamptz not null default now(),
  check (ended_at is null or ended_at >= started_at),
  -- The keyword index of the turn (see the note at the top of 0003): whole words with the 'simple' configuration (no stemming: any script), cut so a huge turn cannot break the index.
  search       tsvector generated always as (to_tsvector('simple', left(asked, 200000) || ' ' || left(answered, 200000))) stored
);
create index turns_agent_time_idx on turns (agent_id, started_at desc);
create index turns_chat_idx on turns (chat_id, started_at);
create index turns_said_by_idx on turns (said_by);
create index turns_search_idx on turns using gin (search);
create index turns_trgm_idx on turns using gin ((left(asked, 20000) || ' ' || left(answered, 20000)) gin_trgm_ops);

create trigger templates_id_permanent before update on templates for each row execute function forbid_id_change();
create trigger agents_id_permanent    before update on agents    for each row execute function forbid_id_change();
create trigger chats_id_permanent     before update on chats     for each row execute function forbid_id_change();
create trigger turns_id_permanent     before update on turns     for each row execute function forbid_id_change();
create trigger templates_touch before update on templates for each row execute function touch_updated();
create trigger agents_touch    before update on agents    for each row execute function touch_updated();
create trigger chats_touch     before update on chats     for each row execute function touch_updated();
