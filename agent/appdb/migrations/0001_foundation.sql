-- 0001 foundation (TRIAD memory build, step 1: the app's own Postgres database).
-- What is here: the one extension, the TYPED PERMANENT IDS as database types, the audience type, and the helper functions the tables use.
-- Run only by the runner (agent/appdb/migrate.ts), once, each file in one transaction. NEVER edit a file that has been applied: add a new numbered file.

-- Trigram matching (partial words and typos, any script). It is a "trusted" extension: the database's owner may create it, no superuser needed.
create extension if not exists pg_trgm;

-- TYPED PERMANENT IDS. A column of one of these types cannot hold an id of another kind: the database refuses it.
-- Every id is "<kind>:<text>"; the text is letters, digits, dot, dash and underscore (a uuid fits). The ids of rows this database makes (mem:, rec:, turn:) default to "<kind>:" + a random uuid.
create domain agent_id    as text constraint agent_id_shape    check (value ~ '^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
create domain template_id as text constraint template_id_shape check (value ~ '^template:[a-z0-9][a-z0-9-]{0,39}$');
create domain chat_id     as text constraint chat_id_shape     check (value ~ '^chat:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
create domain turn_id     as text constraint turn_id_shape     check (value ~ '^turn:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
create domain mem_id      as text constraint mem_id_shape      check (value ~ '^mem:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
create domain rec_id      as text constraint rec_id_shape      check (value ~ '^rec:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
-- A human is a CRM user: human:<the CRM user's id>.
create domain human_id    as text constraint human_id_shape    check (value ~ '^human:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
-- A row of the CRM, named but never copied: crm:<table>:<id>.
create domain crm_id      as text constraint crm_id_shape      check (value ~ '^crm:[a-z][a-z0-9_]{0,39}:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
-- Any of the above: the two ends of an edge, a read's target.
create domain typed_id    as text constraint typed_id_shape    check (
  value ~ '^(agent|chat|turn|mem|rec|human):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
  or value ~ '^template:[a-z0-9][a-z0-9-]{0,39}$'
  or value ~ '^crm:[a-z][a-z0-9_]{0,39}:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
-- Whose memory a row belongs to: an agent (an instance), a template (shared by its instances) or a human (small, curated).
create domain memory_owner_id as text constraint memory_owner_id_shape check (
  value ~ '^(agent|human):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
  or value ~ '^template:[a-z0-9][a-z0-9-]{0,39}$');
-- Who said or did something: a human or an agent.
create domain actor_id    as text constraint actor_id_shape    check (value ~ '^(agent|human):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');

-- THE AUDIENCE: who may read a row. A row with an empty audience is read by NOBODY (default deny); the one access function (agent/appdb/access.ts) is the only reader of it.
--   { "owners": true }            the owners of the app
--   { "humans": ["human:..."] }   these people          { "agents": ["agent:..."] }   these agents          { "chats": ["chat:..."] }   the agents in these chats
--   { "readers_of_owner": true }  everyone who may read the memory this row belongs to
-- Nothing else is a key. The checks below refuse an unknown key, a wrong type and an id of the wrong kind.
create function audience_ok(a jsonb) returns boolean language plpgsql immutable as $$
declare
  k text;
  e jsonb;
  pat text;
begin
  if a is null or jsonb_typeof(a) <> 'object' then return false; end if;
  for k in select jsonb_object_keys(a) loop
    if k in ('owners', 'readers_of_owner') then
      if jsonb_typeof(a -> k) <> 'boolean' then return false; end if;
    elsif k in ('humans', 'agents', 'chats') then
      if jsonb_typeof(a -> k) <> 'array' then return false; end if;
      pat := case k when 'humans' then '^human:' when 'agents' then '^agent:' else '^chat:' end || '[A-Za-z0-9][A-Za-z0-9._-]{0,127}$';
      for e in select jsonb_array_elements(a -> k) loop
        if jsonb_typeof(e) <> 'string' or (e #>> '{}') !~ pat then return false; end if;
      end loop;
    else
      return false;
    end if;
  end loop;
  return true;
end $$;
create domain audience as jsonb constraint audience_valid check (audience_ok(value));

-- PERMANENT: an id never changes. Every table with an id attaches this.
create function forbid_id_change() returns trigger language plpgsql as $$
begin
  if new.id is distinct from old.id then
    raise exception 'ids are permanent: % cannot change its id', tg_table_name using errcode = '23514';
  end if;
  return new;
end $$;

create function touch_updated() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;
