# The app's own database: migrations, the runner, the backup and how to restore (TRIAD memory build, step 1)

PostgreSQL 18 on the Server, localhost only. One database `shubham_agentic`, one role `shubham_agentic_app` (not a superuser). Step 1 made the tables, the rules and the plumbing; step 2 (the real agent record) is the first thing that writes to it.

## Where the hub finds it (one setting, one password)
- `app-db.json` in the agentic state folder (`%LOCALAPPDATA%\shubham-agentic\agent\agentic\`): `{ "host", "port", "database", "role" }`, none secret. A missing file means `127.0.0.1`, `5432`, `shubham_agentic`, `shubham_agentic_app`. A key that is not one of those four (a typo, or a password put there by mistake) makes the file "not valid" and the status line says so. Moving the database to another PC is a change of this one file.
- The password is read from `app-db.pass` in the same folder (written only by the "Database password" field in Settings > Security, mode 0600 and locked to this Windows user), else from the environment variable `SHUBHAM_AGENTIC_PG_PASSWORD` (the hub and the runner only). It is never logged, never in an answer or an error, never on a command line.

## The files
| file | what |
|---|---|
| `0001_foundation.sql` | the one extension (pg_trgm), the typed permanent ids as database types (`agent_id`, `template_id`, `chat_id`, `turn_id`, `mem_id`, `rec_id`, `human_id`, `crm_id`, `typed_id`, `memory_owner_id`, `actor_id`), the `audience` type, the helper functions |
| `0002_agents_chats_turns.sql` | `templates`, `agents`, `chats` (each has exactly one agent), `turns`, the view `agent_chat_counts` |
| `0003_memory_records_edges.sql` | `entries`, `records` and `shapes`, the ONE `edges` table (and `links`, a view of it), `outbox`, `read_log`, `settings` |
| `0004_agent_record.sql` | step 2, structure only: a template's purpose line, and `agents.name_key` (case and accents do not count: no two agents share a name), unique and kept by a trigger |

- **Typed permanent ids.** Every id is `<kind>:<text>`; a column of one of these types refuses an id of another kind, and a trigger refuses to change an id once written.
- **The audience.** Every row someone may read has an `audience` (`owners`, `humans`, `agents`, `chats`, `readers_of_owner`). An empty audience is read by nobody. The ONE access function is `agent/appdb/access.ts`; since step 2 the agent record's list is read through it, and nothing else yet.
- **The keyword index** is not a table: it is a generated `tsvector` column plus a GIN index on `entries`, `records` and `turns`, so it cannot drift from the text and needs no job. It is of two kinds on purpose. *Full text with the `simple` configuration*: whole words, no stemming, so it behaves the same for English, Hindi, Marathi and mixed text (there is no Hindi or Marathi stemmer in Postgres, and a wrong stemmer is worse than none). *Trigrams* (`pg_trgm`): partial words and typos in any script. Meaning-based search (vectors) is step 8.
- **No vectors table and no vector column.** pgvector is not installed. Step 8 adds a numbered migration with the vectors table and the extension, after Shubham's OK for the download.
- **Records without migrations.** `records.data` is any json object; the database itself computes `shape` (the md5 of the sorted field names and their json types) and counts it in `shapes`. A shape that repeats enough gets a typed view and indexes later; no data moves.
- **One edges table.** Every link is a row of `edges` (`from_id`, `to_id`, `relation`, its own `audience`); `links` is only a view of the rows whose two ends are records.

## Step 2: the real agent record (migration 0004 and agent/appdb/agents.ts)
- **0004 is structure only**: `templates.purpose` (a purpose line, at most 200 characters) and `agents.name_key` (unique; case and accents do not count, the hub sets it with the page's own rule `foldName`, a plain insert gets the lower-case name). It makes no row.
- **The import (once).** When the app database is READY (the password is set, it answers and every migration of the build is applied) the hub's timer reads `named-agents.json` and makes the one default template `template:default` (named "Agent") and one agent per name, id `agent:<the old uuid>`, time = the file's `addedAt`, in ONE transaction that ends by writing the setting `agents_import_done` (`{ at, imported, skipped }`). Run again, nothing changes. Afterwards a catch-up adds an agent that only the file has (added while the database was not ready); it never deletes and never re-enables. The log says counts only. **The old file is never changed by the import, and keeps being written by Add Agent**, so going back loses nothing.
- **Add Agent** writes the database and the file in ONE transaction (the file is written last, before the commit); when the database is not ready it writes the file alone, and the answer says which (`saved`).
- **Reading**: `GET /agentic/agent-records` (the owners', through the one access function). The chat count is ALL of an agent's chats and "running" is open or idle; chats are linked to agents in step 3, so it is 0 until then.
- **Before the real data**: the import writes the first real rows, so it is held until both Postgres passwords are changed (Agent 14 N8). Applying 0004 (`migrate-cli.ts run`) only adds the two columns.

## Step 3: the chats view (no new migration: agent/appdb/chat-links.ts over the `chats` table of 0002)
- **A chat is linked to an agent by an owner's act**, one chat at a time (no bulk mapping, nothing links itself): one row of `chats` (its primary key is the chat's id, so a chat has exactly ONE agent). The row keeps only what is stable: `id` = `chat:<the hub's id of the chat, its floor agent's id>`, `agent_id`, `floor` (the floor's name when it was linked, shown if the chat is gone) and `created_at` (when it was linked; a move starts it again). The columns `state` and `pc` are never read or written: **a chat's live state (running, asking, idle, stopped; where; when it last did something) is asked from the hub at each request and never stored.**
- Link, move (only when asked: `move: true`) and unlink are ONE transaction each under the same lock as the rest of the agent record. A chat with remembered turns (step 6) is never moved or unlinked. Unlinking takes only the link; the hub's chat is untouched; a chat the hub no longer has stays listed as "gone" until an owner unlinks it.
- **Reading**: `GET /agentic/agent-records/<agent id>/chats` (the agent's chats merged with the live state), `GET /agentic/agent-records/linkable-chats` (every floor chat not linked yet, grouped by floor), and the Overview's count in `GET /agentic/agent-records` (`chats: { total, running }`: total = linked chats, running = those the hub says are live now). Writes: `POST .../chats/link { chat, move? }` and `POST .../chats/unlink { chat }`. All the owners' only; reads through the one access function.

## Step 4: every new chat first asks for an agent (no new migration: agent/appdb/agents.ts ensureOwnAssistantRow, agent/agentic/agent-ask.ts)
- **A person's own Assistant as an agent record** is made the first time it is needed, never twice: its id is `agent:assistant-<the CRM person's id, lower case>`, so the primary key is the stable key (no column, no index, no migration); the check and the insert run under the same advisory lock as every other write of the agent record, so a double tap and two hubs at once get ONE row. It is an instance of the default template, named "<name> Assistant" (a short tail of the person's id is added when another agent already has that name, so the unique name key of 0004 never refuses it). It is not the floor "My Assistant" (F-162), which is untouched.
- **What a person reads** (the one access function): an owner reads every agent; anybody else reads exactly their own Assistant. The record's audience is `{ owners, humans: [that person] }` for an Assistant and `{ owners }` for every other agent.
- **The link** is still written only through `chat-links.ts`, when the chat is made, never as a move. The setting "Ask for an agent when starting a chat" no longer exists (order o0a22, 2 Dec 2026): the step is always on, and on a floor made on the Agentic Platform (Shubham) page a create without an agent is refused; nothing is stored for it, not a table and not a file.

## Applying them (once, after review) and checking
The hub never runs migrations by itself. A person runs:

    node agent/appdb/migrate-cli.ts status      (reads only: applied, waiting, changed)
    node agent/appdb/migrate-cli.ts run         (applies what waits, in order, each file in ONE transaction)

with the password in a process variable for that one command (PowerShell: `$env:SHUBHAM_AGENTIC_PG_PASSWORD = '...'`, run, then `Remove-Item Env:SHUBHAM_AGENTIC_PG_PASSWORD`). The runner records each file with a checksum in `schema_migrations`; running it again does nothing; a file that was edited after it ran, or a database that has a migration this build does not have, is an error and nothing more is applied. To change the database, add a new numbered file; never edit one that has run.

## Backup (run by the hub) and restore
Once a day, when the database is ready, the hub runs `pg_dump -Fc` for this database into `%LOCALAPPDATA%\shubham-agentic\backups\pg\shubham_agentic-YYYYMMDD-HHMMSS.dump` (a folder only this user can read), keeps the newest 7, and shows the time of the newest in Settings. The password goes to `pg_dump` in its own environment (`PGPASSWORD`) only.

To restore, always into a NEW empty database, never over the live one:

    createdb -h 127.0.0.1 -p 5432 -U postgres -O <role> restored_check
    pg_restore --no-owner --no-privileges -h 127.0.0.1 -p 5432 -U <role> -d restored_check "<file>.dump"

(`createdb` is run by the Server's administrator login `postgres`, because the app's role may not create databases; `-O <role>` hands the new database to the app's role, and the restore then runs as that role, as the migrations do. `pg_restore` and `createdb` are in `C:\Program Files\PostgreSQL\18\bin`; give each password when asked.) Look at it (`psql -d restored_check -c "\dt"`), and only then point `app-db.json`'s `database` at it, or copy what you need. These two commands are run against a scratch database by `agent/appdb/appdb-backup.test.ts` on every test run (with the scratch administrator in place of `postgres`).
