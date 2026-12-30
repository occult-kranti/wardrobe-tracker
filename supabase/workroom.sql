-- ============================================================================
-- ALMARI — THE WORKROOM'S DOOR
--
-- The two team boards (company/tracker.html, company/build.html) ask one
-- question before they open. This file is the whole of the answering side:
-- the page holds no answer, no hash and no rule it could be talked out of.
--
--   · The answer is kept only as bcrypt (cost 12) over a normalised form.
--   · A right answer buys a session that ends after 12 hours. Only the hash of
--     the session token is stored, so reading this table opens nothing.
--   · Wrong tries are counted HERE, by network, by device and in total.
--     Neither clearing the browser nor making a request fail clears them.
--   · The first answer can only be set with a one-time setup link, which only
--     somebody with SQL access to this project can make:
--         select almari_private.workroom_setup_link();
--     The same line is the way back in when the answer is forgotten. The old
--     answer keeps working until the new one is saved.
--
-- Safe to run again: it never touches the boards' rows, an answer that has
-- been set, or anybody's session. It does NOT close the table to direct
-- requests; supabase/workroom-close.sql does, and must run after the page that
-- asks the question is live, or the boards stop saving.
--
-- The functions in `public` are SECURITY DEFINER and callable by anon on
-- purpose: they are the door. Everything behind it is in almari_private, which
-- the API does not expose and anon cannot use.
-- ============================================================================

create extension if not exists pgcrypto with schema extensions;

create schema if not exists almari_private;
revoke all on schema almari_private from public, anon, authenticated;

create table if not exists almari_private.workroom_gate (
  only_row    boolean primary key default true check (only_row),
  answer_hash text,
  set_at      timestamptz,
  setup_hash  bytea,
  setup_until timestamptz,
  salt        bytea not null default extensions.gen_random_bytes(32)
);
insert into almari_private.workroom_gate (only_row) values (true) on conflict do nothing;

create table if not exists almari_private.workroom_sessions (
  token_hash bytea primary key,
  opened_at  timestamptz not null default now(),
  expires_at timestamptz not null
);

-- A device that has opened the boards before. It opens nothing by itself: it
-- only gives that device its own count of wrong tries, so a stranger who spends
-- everybody's tries cannot shut the owner's own phone out.
create table if not exists almari_private.workroom_devices (
  device_hash bytea primary key,
  added_at    timestamptz not null default now(),
  seen_at     timestamptz not null default now()
);

-- Networks are stored salted and hashed, never as addresses.
create table if not exists almari_private.workroom_tries (
  bucket       text primary key,
  fails        int not null default 0,
  rounds       int not null default 0,
  last_at      timestamptz not null default now(),
  locked_until timestamptz
);

-- Tries used today, for devices that have been in before and for all the others
-- together, kept as (day number * 1000 + tries).
--
-- Sequences, because a sequence is the one thing a rollback does not undo. The
-- API lets a caller read a function's answer and make the same request fail
-- (GET runs read-only; a ?select= cast can error on one answer and not the
-- other), which rolls back an ordinary count while still telling right from
-- wrong. So a try is counted here BEFORE the answer is looked at.
create sequence if not exists almari_private.workroom_tally_new;
create sequence if not exists almari_private.workroom_tally_known;

alter table almari_private.workroom_gate     enable row level security;
alter table almari_private.workroom_sessions enable row level security;
alter table almari_private.workroom_devices  enable row level security;
alter table almari_private.workroom_tries    enable row level security;

revoke all on all tables in schema almari_private from public, anon, authenticated;
revoke all on all sequences in schema almari_private from public, anon, authenticated;

-- ------------------------------------------------------------- the parts ----

-- Capitals, doubled spaces and spaces at the ends do not matter. Phones add all
-- three without asking.
create or replace function almari_private.workroom_plain(p text)
returns text language sql immutable set search_path = '' as $$
  select lower(btrim(regexp_replace(normalize(left(coalesce(p, ''), 1000), NFKC), '\s+', ' ', 'g')))
$$;

create or replace function almari_private.workroom_digest(p text)
returns text language sql immutable set search_path = '' as $$
  -- bcrypt reads only 72 bytes, so it is given a digest rather than the words.
  select encode(sha256(convert_to(almari_private.workroom_plain(p), 'UTF8')), 'hex')
$$;

create or replace function almari_private.workroom_key(p text)
returns bytea language sql immutable set search_path = '' as $$
  select case when p ~ '^[0-9a-f]{40,64}$' then sha256(convert_to('workroom ' || p, 'UTF8')) end
$$;

create or replace function almari_private.workroom_is_open(p_token text)
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from almari_private.workroom_sessions s
                 where s.token_hash = almari_private.workroom_key(p_token) and s.expires_at > now())
$$;

-- The caller's network. Cloudflare sets cf-connecting-ip in front of the API
-- and overwrites whatever a caller sends. IPv6 is counted by /64, which is what
-- one household or one phone holds.
create or replace function almari_private.workroom_network()
returns text language plpgsql stable set search_path = '' as $$
declare h json; a inet;
begin
  h := nullif(current_setting('request.headers', true), '')::json;
  a := nullif(btrim(coalesce(h ->> 'cf-connecting-ip', '')), '')::inet;
  if a is null then return null; end if;
  if family(a) = 6 then a := network(set_masklen(a, 64)); end if;
  return 'net:' || (select encode(sha256(g.salt || convert_to(a::text, 'UTF8')), 'hex')
                    from almari_private.workroom_gate g);
exception when others then
  return null;  -- counted in the day's total all the same
end $$;

-- Seconds until any of these buckets may try again; 0 when they may now.
create or replace function almari_private.workroom_wait(p_buckets text[])
returns int language sql stable set search_path = '' as $$
  select coalesce(max(ceil(extract(epoch from t.locked_until - now())))::int, 0)
  from almari_private.workroom_tries t
  where t.bucket = any(p_buckets) and t.locked_until > now()
$$;

create or replace function almari_private.workroom_today()
returns bigint language sql volatile set search_path = '' as $$
  select floor(extract(epoch from clock_timestamp()) / 86400)::bigint * 1000
$$;

create or replace function almari_private.workroom_used(p_known boolean)
returns int language plpgsql volatile set search_path = '' as $$
declare v bigint;
begin
  if p_known then select s.last_value into v from almari_private.workroom_tally_known s;
  else select s.last_value into v from almari_private.workroom_tally_new s; end if;
  return greatest(v - almari_private.workroom_today(), 0);
end $$;

create or replace function almari_private.workroom_count(p_known boolean, p_used int)
returns void language plpgsql set search_path = '' as $$
begin
  perform setval(case when p_known then 'almari_private.workroom_tally_known'::regclass
                      else 'almari_private.workroom_tally_new'::regclass end,
                 almari_private.workroom_today() + p_used);
end $$;

-- One wrong try. A network gets 5 before it waits, a known device 10; the wait
-- starts at 15 minutes and doubles up to a day. This is the courteous limit;
-- the 100 a day in workroom_try is the one that cannot be dodged.
create or replace function almari_private.workroom_miss(p_bucket text)
returns int language plpgsql set search_path = '' as $$
declare t almari_private.workroom_tries; allowed int;
begin
  allowed := case when p_bucket like 'device:%' then 10 else 5 end;
  insert into almari_private.workroom_tries (bucket) values (p_bucket) on conflict do nothing;
  select * into t from almari_private.workroom_tries where bucket = p_bucket for update;
  if t.last_at < now() - interval '1 day' then
    t.fails := 0; t.rounds := 0; t.locked_until := null;
  end if;
  t.fails := t.fails + 1;
  if t.fails >= allowed then
    t.fails := 0;
    t.rounds := least(t.rounds + 1, 10);
    t.locked_until := now() + least(interval '15 minutes' * power(2, t.rounds - 1), interval '1 day');
  end if;
  update almari_private.workroom_tries
     set fails = t.fails, rounds = t.rounds, last_at = now(), locked_until = t.locked_until
   where bucket = p_bucket;
  return case when t.locked_until > now() then 0 else allowed - t.fails end;
end $$;

-- Checks one answer and does the counting. Returns {ok:true} or the reason not.
-- Devices that have been in before get 100 tries a day between them, everybody
-- else another 100. Two counts and two locks, so that strangers can use up
-- neither the tries nor the turn of somebody who belongs here.
create or replace function almari_private.workroom_try(p_answer text, p_device text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  dev bytea; bucket_ text; w int; kept text; tries_left int; used int;
  known boolean; midnight int;
begin
  select d.device_hash into dev from almari_private.workroom_devices d
   where d.device_hash = almari_private.workroom_key(p_device);
  known := dev is not null;
  bucket_ := case when known then 'device:' || encode(dev, 'hex') else almari_private.workroom_network() end;
  midnight := 86400 - (extract(epoch from now())::bigint % 86400)::int;

  w := almari_private.workroom_wait(array[bucket_]);
  if almari_private.workroom_used(known) >= 100 then w := greatest(w, midnight); end if;
  if w > 0 then return jsonb_build_object('ok', false, 'reason', 'wait', 'wait', w); end if;

  -- One answer is checked at a time. Tries sent in parallel are turned away
  -- instead of queueing, so they can neither slip past the count nor hold the
  -- database's connections, which other apps in this project share.
  if not pg_try_advisory_xact_lock(case when known then 77102 else 77101 end) then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  w := almari_private.workroom_wait(array[bucket_]);
  used := almari_private.workroom_used(known);
  if used >= 100 then w := greatest(w, midnight); end if;
  if w > 0 then return jsonb_build_object('ok', false, 'reason', 'wait', 'wait', w); end if;

  select g.answer_hash into kept from almari_private.workroom_gate g;
  if kept is null then return jsonb_build_object('ok', false, 'reason', 'not_set'); end if;

  -- Counted first, where no rollback reaches. Everything above this line is the
  -- same for a right answer and a wrong one, and has to stay so.
  perform almari_private.workroom_count(known, used + 1);

  if extensions.crypt(almari_private.workroom_digest(p_answer), kept) = kept then
    perform almari_private.workroom_count(known, used);
    delete from almari_private.workroom_tries t where t.bucket = bucket_;
    return jsonb_build_object('ok', true);
  end if;

  if bucket_ is not null then tries_left := almari_private.workroom_miss(bucket_); end if;
  w := almari_private.workroom_wait(array[bucket_]);
  if used + 1 >= 100 then w := greatest(w, midnight); end if;
  return jsonb_build_object('ok', false, 'reason', 'wrong', 'left', tries_left, 'wait', w);
end $$;

-- Opens a session and, for a device not seen before, remembers it.
create or replace function almari_private.workroom_let_in(p_device text)
returns jsonb language plpgsql set search_path = '' as $$
declare token text := encode(extensions.gen_random_bytes(32), 'hex'); device text; until timestamptz := now() + interval '12 hours';
begin
  delete from almari_private.workroom_sessions s where s.expires_at < now();
  delete from almari_private.workroom_devices d where d.seen_at < now() - interval '180 days';
  delete from almari_private.workroom_tries t
   where t.last_at < now() - interval '2 days' and coalesce(t.locked_until, now()) <= now();
  insert into almari_private.workroom_sessions (token_hash, expires_at)
  values (almari_private.workroom_key(token), until);
  update almari_private.workroom_devices d set seen_at = now()
   where d.device_hash = almari_private.workroom_key(p_device);
  if found then device := p_device;
  else
    device := encode(extensions.gen_random_bytes(32), 'hex');
    insert into almari_private.workroom_devices (device_hash) values (almari_private.workroom_key(device));
  end if;
  return jsonb_build_object('ok', true, 'token', token, 'until', until, 'device', device);
end $$;

-- Too short is refused because this answer is the only thing at the door. Ten
-- characters also rules out a real nickname, which friends could guess.
create or replace function almari_private.workroom_keep(p_answer text)
returns text language plpgsql set search_path = '' as $$
declare n int := char_length(almari_private.workroom_plain(p_answer));
begin
  if n < 10 then return 'short'; end if;
  if n > 200 then return 'long'; end if;
  update almari_private.workroom_gate
     set answer_hash = extensions.crypt(almari_private.workroom_digest(p_answer), extensions.gen_salt('bf', 12)),
         set_at = now(), setup_hash = null, setup_until = null
   where only_row;
  -- A new answer ends every session and forgets every device and count.
  delete from almari_private.workroom_sessions where true;
  delete from almari_private.workroom_devices where true;
  delete from almari_private.workroom_tries where true;
  perform almari_private.workroom_count(true, 0);
  perform almari_private.workroom_count(false, 0);
  return null;
end $$;

-- ------------------------------------------------ for the owner, in SQL ----

-- Makes the one-time link that sets the answer. Good for 7 days or one use;
-- making another cancels the one before. The code sits after the #, which
-- browsers never send to a server.
create or replace function almari_private.workroom_setup_link(
  p_page text default 'https://occult-kranti.github.io/wardrobe-tracker/company/tracker.html')
returns text language plpgsql set search_path = '' as $$
declare code text := encode(extensions.gen_random_bytes(20), 'hex');
begin
  update almari_private.workroom_gate
     set setup_hash = almari_private.workroom_key(code), setup_until = now() + interval '7 days'
   where only_row;
  return p_page || '#setup=' || code;
end $$;

-- -------------------------------------------------- what the page calls ----

create or replace function public.workroom_status(p_token text default null, p_code text default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'set',   g.answer_hash is not null,
    'open',  almari_private.workroom_is_open(p_token),
    'setup', coalesce(g.setup_until > now() and g.setup_hash = almari_private.workroom_key(p_code), false))
  from almari_private.workroom_gate g
$$;

create or replace function public.workroom_unlock(p_answer text, p_device text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb := almari_private.workroom_try(p_answer, p_device);
begin
  if not (r ->> 'ok')::boolean then return r; end if;
  return almari_private.workroom_let_in(p_device);
end $$;

create or replace function public.workroom_set_answer(p_code text, p_answer text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare g almari_private.workroom_gate; bad text;
begin
  -- Checked before the row is locked, so a stranger's junk codes hold nothing.
  if not exists (select 1 from almari_private.workroom_gate x
                 where x.setup_until > now() and x.setup_hash = almari_private.workroom_key(p_code)) then
    return jsonb_build_object('ok', false, 'reason', 'link');
  end if;
  select * into g from almari_private.workroom_gate where only_row for update;
  if g.setup_hash is null or g.setup_until <= now()
     or g.setup_hash is distinct from almari_private.workroom_key(p_code) then
    return jsonb_build_object('ok', false, 'reason', 'link');
  end if;
  bad := almari_private.workroom_keep(p_answer);
  if bad is not null then return jsonb_build_object('ok', false, 'reason', bad); end if;
  return almari_private.workroom_let_in(null);
end $$;

create or replace function public.workroom_change_answer(p_token text, p_current text, p_answer text, p_device text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb; bad text;
begin
  if not almari_private.workroom_is_open(p_token) then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  r := almari_private.workroom_try(p_current, p_device);
  if not (r ->> 'ok')::boolean then return r; end if;
  bad := almari_private.workroom_keep(p_answer);
  if bad is not null then return jsonb_build_object('ok', false, 'reason', bad); end if;
  return almari_private.workroom_let_in(null);
end $$;

create or replace function public.workroom_lock(p_token text)
returns jsonb language sql security definer set search_path = '' as $$
  with gone as (delete from almari_private.workroom_sessions s
                where s.token_hash = almari_private.workroom_key(p_token) returning 1)
  select jsonb_build_object('ok', true) from (select count(*) from gone) x
$$;

create or replace function public.workroom_read(p_token text, p_board int)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not almari_private.workroom_is_open(p_token) then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  if p_board is null or p_board not in (1, 2) then
    return jsonb_build_object('ok', false, 'reason', 'board');
  end if;
  return jsonb_build_object('ok', true, 'doc', (select w.doc from public.almari_workroom w where w.id = p_board));
end $$;

create or replace function public.workroom_save(p_token text, p_board int, p_doc jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not almari_private.workroom_is_open(p_token) then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  if p_board is null or p_board not in (1, 2) then
    return jsonb_build_object('ok', false, 'reason', 'board');
  end if;
  -- An empty or misshapen document would wipe a board for everybody.
  if p_doc is null or jsonb_typeof(p_doc) <> 'object' or jsonb_typeof(p_doc -> 'tasks') is distinct from 'array'
     or jsonb_typeof(p_doc -> 'people') is distinct from 'array' or jsonb_array_length(p_doc -> 'tasks') = 0
     or octet_length(p_doc::text) > 3000000 then
    return jsonb_build_object('ok', false, 'reason', 'doc');
  end if;
  insert into public.almari_workroom as w (id, doc, updated_at) values (p_board, p_doc, now())
  on conflict (id) do update set doc = excluded.doc, updated_at = excluded.updated_at;
  return jsonb_build_object('ok', true);
end $$;

revoke all on all functions in schema almari_private from public, anon, authenticated;

do $$
declare f text;
begin
  foreach f in array array[
    'public.workroom_status(text, text)', 'public.workroom_unlock(text, text)',
    'public.workroom_set_answer(text, text)', 'public.workroom_change_answer(text, text, text, text)',
    'public.workroom_lock(text)', 'public.workroom_read(text, int)', 'public.workroom_save(text, int, jsonb)']
  loop
    execute format('revoke all on function %s from public, authenticated', f);
    execute format('grant execute on function %s to anon', f);
  end loop;
end $$;
