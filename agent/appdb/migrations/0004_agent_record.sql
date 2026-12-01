-- 0004 the real agent record (TRIAD memory step 2: "the Overview tab"). Only what 0002 lacks; 0001 to 0003 are applied to the real database and are never edited.
-- It adds nothing but structure: no row is made here. The one default template and the agents of named-agents.json are made by the hub's one-time import (agent/appdb/agents.ts), never by a migration.

-- A template has a name (0002) and a purpose line: what an agent made from it is for, in a plain sentence.
alter table templates add column purpose text not null default '' check (length(purpose) <= 200);

-- What two agents' names must differ in: case and accents do not count ("Zoë" and "zoe" are one name), exactly as the page's own rule says (shared/named-agents.ts foldName). The hub sets name_key with that very
-- function; a plain insert (a test, a later step) gets the lower-case trimmed name, so the column is never empty and two agents never share one.
alter table agents add column name_key text;
update agents set name_key = lower(btrim(name)) where name_key is null;
alter table agents alter column name_key set not null;
alter table agents add constraint agents_name_key_len check (length(name_key) between 1 and 240);
create unique index agents_name_key_idx on agents (name_key);

create function agents_name_key() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.name_key is null or btrim(new.name_key) = '' then new.name_key := lower(btrim(new.name)); end if;
  elsif new.name is distinct from old.name and new.name_key is not distinct from old.name_key then
    -- a renamed agent whose key was not given anew: the key follows the name.
    new.name_key := lower(btrim(new.name));
  end if;
  return new;
end $$;
create trigger agents_name_key_set before insert or update of name on agents for each row execute function agents_name_key();
