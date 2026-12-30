# The Workroom — how the boards are shared, and who gets in

The two boards (`tracker.html`, the Workroom, and `build.html`, the Tech
Workbench) are saved in one Supabase table, one row each. Before either opens, it
asks one question. One answer opens both.

## What happens at the door

- The answer is checked in the database, never in the page. It is stored as bcrypt
  and cannot be read back by anybody, including us.
- A right answer opens a session for **12 hours**. **Lock** in the header ends it
  sooner.
- Wrong answers are counted in the database: 5 from one network (10 from a device
  that has been in before), then a wait of 15 minutes that doubles up to a day.
  Devices that have been in before get 100 a day between them, all others another 100.
  Clearing the browser, or making a request fail, changes nothing. After the answer
  changes, only the device that changed it still counts as one that has been in.
- The table takes no direct requests. The `anon` key is public and opens nothing
  here; only the `workroom_*` functions reach the rows.

## Setting, changing and forgetting the answer

- **First time, or forgotten:** in the Supabase SQL editor, run

  ```sql
  select almari_private.workroom_setup_link();
  ```

  and open the link it gives. It works once, for 7 days, and lets you choose the
  answer. The old answer keeps working until the new one is saved. Treat the link
  like the answer: whoever opens it first chooses.
- **To change it:** open the board, press **Change answer**, and give the old one and
  the new one. Everybody else is asked again.

At least 10 characters. Capitals and extra spaces do not matter. Friends can guess a
nickname, so use three or four random words.

## Sharing

- Everyone who is in sees everyone's changes within about five seconds.
- Merge is per task, by timestamp: two people editing different tasks never
  clobber each other. Two people editing *the same* task in the same five
  seconds — the later save wins, and the earlier one is lost.
- It keeps working offline until the session ends. Edits wait on the device, the
  header says **Not sent yet**, and they go up on the next successful save.
- When the session ends, the copy on the device is cleared, unless it holds edits
  that have not gone up yet.

## Setting it up from nothing

1. Make a project at [supabase.com](https://supabase.com) and create the table:

   ```sql
   create table almari_workroom (
     id int primary key,
     doc jsonb not null,
     updated_at timestamptz default now()
   );
   alter table almari_workroom enable row level security;
   ```

   **Add no policies.** With row-level security on and no policy, nobody can reach
   the table directly, which is the point.
2. Run `supabase/workroom.sql`.
3. Put the project URL and the `anon` key in the `SYNC` block at the top of
   `company/tracker.js` and `company/build.js`, commit, and push.
4. Run `supabase/workroom-close.sql` once the new page is live.
5. Make a setup link, as above, and choose the answer.

## Notes

- **What this does not cover.** The plan the boards started from (`SEED_TASKS`) is
  in this public repository, and in `tracker.js` and `build.js` on the site. The
  question protects what the team has written since: status, notes, dates, people.
- **Signing in is a name badge, not a password.** Anyone who is in can pick any
  name. It labels edits and notes so the team knows who did what.
- **Never put passwords, bank details, or anything about a person who has not
  consented into this board.**
- **The Export button** writes the whole board to a JSON file. Take one before any
  big reorganisation.
- **Seed data** is only used the first time a browser or a fresh database opens the
  board; after that the stored document wins, unless `SEED_REV` in `board.js` goes up.
- **If Supabase is ever the wrong answer**, the storage layer is `gate.js` and four
  functions in `board.js` (`pullShared`, `pushShared`, `mergeDocs`, `persist`).
- **Tests:** `node scripts/test-workroom.mjs` covers the boards without a server, and
  `node scripts/test-workroom-door.mjs` covers the door against a local Postgres.
