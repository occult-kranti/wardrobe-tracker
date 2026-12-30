-- ============================================================================
-- ALMARI — CLOSING THE WORKROOM'S TABLE
--
-- Run this AFTER supabase/workroom.sql and after the page that asks the
-- question is live. From then on the boards are read and saved only through
-- the workroom_* functions, and a direct request to the table gets nothing.
--
-- It first keeps a copy of the rows as they stood, inside the database and out
-- of the API's reach. No row is changed.
-- ============================================================================

begin;

create table if not exists almari_private.workroom_before_lock as
  select w.*, now() as copied_at from public.almari_workroom w;
alter table almari_private.workroom_before_lock enable row level security;
revoke all on almari_private.workroom_before_lock from public, anon, authenticated;

alter table public.almari_workroom enable row level security;
drop policy if exists "team read"  on public.almari_workroom;
drop policy if exists "team write" on public.almari_workroom;
drop policy if exists "team edit"  on public.almari_workroom;
revoke all on public.almari_workroom from public, anon, authenticated;

commit;

-- To put it back exactly as it was before (open to anyone who has the key, so
-- only as a last resort):
--
--   grant all on public.almari_workroom to anon, authenticated;
--   create policy "team read"  on public.almari_workroom for select using (true);
--   create policy "team write" on public.almari_workroom for insert with check (true);
--   create policy "team edit"  on public.almari_workroom for update using (true);
--
-- And the rows, if a board was ever lost:
--
--   update public.almari_workroom w set doc = b.doc, updated_at = b.updated_at
--     from almari_private.workroom_before_lock b where b.id = w.id;
