-- MTG collection viewer: database setup for Supabase.
-- Paste the whole file into the Supabase SQL editor and press Run. Safe to run again.
--
-- Rules:
--   * Only invited people can sign in (turn off "Allow new users to sign up" in Authentication settings).
--   * Every signed-in member can view every collection. Signed-out visitors get nothing.
--   * A member can change only the collection linked to them. Admins can change everything.

-- === TABLES ===

create table if not exists public.members (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  email        text,
  display_name text,
  is_admin     boolean not null default false,
  created_at   timestamptz not null default now()
);

create table if not exists public.collections (
  id         bigint generated always as identity primary key,
  owner      text not null unique,
  member_id  uuid references public.members (user_id) on delete set null,
  updated_at timestamptz not null default now()
);

-- One row per line of a ManaBox CSV export
create table if not exists public.cards (
  id                      bigint generated always as identity primary key,
  collection_id           bigint not null references public.collections (id) on delete cascade,
  binder_name             text not null default '',
  binder_type             text not null default '',
  name                    text not null default '',
  set_code                text not null default '',
  set_name                text not null default '',
  collector_number        text not null default '',
  foil                    text not null default 'normal',
  rarity                  text not null default '',
  quantity                integer not null default 1 check (quantity > 0),
  manabox_id              text not null default '',
  scryfall_id             text not null default '',
  purchase_price          text not null default '',
  misprint                text not null default 'false',
  altered                 text not null default 'false',
  condition               text not null default '',
  language                text not null default '',
  purchase_price_currency text not null default '',
  added                   text not null default ''
);

create index if not exists cards_collection_id_idx on public.cards (collection_id);
create index if not exists collections_member_id_idx on public.collections (member_id);

-- === HELPERS ===
-- Kept in a "private" schema that the website's API doesn't expose, so nobody can call them directly.
-- Row-level security policies still use them.

create schema if not exists private;
grant usage on schema private to authenticated;

create or replace function private.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from members where user_id = auth.uid());
$$;

create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from members where user_id = auth.uid() and is_admin);
$$;

create or replace function private.can_edit_collection(cid bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select private.is_admin()
      or exists (select 1 from collections where id = cid and member_id = auth.uid());
$$;

create or replace function private.my_collection_ids() returns setof bigint
language sql stable security definer set search_path = public as $$
  select id from collections where member_id = auth.uid();
$$;

-- Every invited person who signs up gets a members row (sign-ups are invite-only)
create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into members (user_id, email, display_name)
  values (new.id, new.email, split_part(coalesce(new.email, ''), '@', 1))
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function private.handle_new_user();

-- Members who already exist in Authentication when this script runs
insert into public.members (user_id, email, display_name)
select id, email, split_part(coalesce(email, ''), '@', 1) from auth.users
on conflict (user_id) do nothing;

-- === ROW-LEVEL SECURITY ===
-- Helper calls are wrapped in (select ...) so they run once per query instead of once per row.

alter table public.members     enable row level security;
alter table public.collections enable row level security;
alter table public.cards       enable row level security;

drop policy if exists members_select on public.members;
drop policy if exists members_admin_update on public.members;
drop policy if exists members_admin_delete on public.members;
create policy members_select on public.members for select to authenticated using ((select private.is_member()));
create policy members_admin_update on public.members for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy members_admin_delete on public.members for delete to authenticated using ((select private.is_admin()));

drop policy if exists collections_select on public.collections;
drop policy if exists collections_admin_all on public.collections;
create policy collections_select on public.collections for select to authenticated using ((select private.is_member()));
drop policy if exists collections_admin_insert on public.collections;
drop policy if exists collections_admin_update on public.collections;
drop policy if exists collections_admin_delete on public.collections;
-- One policy per action, so reads are checked by a single policy
create policy collections_admin_insert on public.collections for insert to authenticated with check ((select private.is_admin()));
create policy collections_admin_update on public.collections for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy collections_admin_delete on public.collections for delete to authenticated using ((select private.is_admin()));

drop policy if exists cards_select on public.cards;
drop policy if exists cards_insert on public.cards;
drop policy if exists cards_update on public.cards;
drop policy if exists cards_delete on public.cards;
create policy cards_select on public.cards for select to authenticated using ((select private.is_member()));
create policy cards_insert on public.cards for insert to authenticated with check (((select private.is_admin()) or collection_id in (select private.my_collection_ids())));
create policy cards_update on public.cards for update to authenticated
  using (((select private.is_admin()) or collection_id in (select private.my_collection_ids()))) with check (((select private.is_admin()) or collection_id in (select private.my_collection_ids())));
create policy cards_delete on public.cards for delete to authenticated using (((select private.is_admin()) or collection_id in (select private.my_collection_ids())));

-- New Supabase projects no longer grant table access to the API roles automatically, so grant it here.
-- Row-level security above still decides which rows each person can see or change.
revoke all on public.members, public.collections, public.cards from anon;
grant usage on schema public to authenticated;
grant select, update, delete on public.members to authenticated;
grant select, insert, update, delete on public.collections, public.cards to authenticated;

-- === UPLOADS ===

-- Insert CSV rows (a JSON array of card objects) into one owner's collection.
-- Send big files in chunks: p_replace = true on the first chunk wipes the old rows.
-- Creates the collection if it is new: an admin can create any owner, a member only one for themselves.
create or replace function public.upload_collection_chunk(p_owner text, p_rows jsonb, p_replace boolean)
returns bigint
language plpgsql security definer set search_path = public as $$
declare
  cid bigint;
begin
  if not private.is_member() then raise exception 'Sign in first.'; end if;
  p_owner := trim(p_owner);
  if p_owner = '' then raise exception 'Enter an owner name.'; end if;

  select id into cid from collections where lower(owner) = lower(p_owner);
  if cid is null then
    if private.is_admin() then
      insert into collections (owner) values (p_owner) returning id into cid;
    elsif exists (select 1 from collections where member_id = auth.uid()) then
      raise exception 'You can only upload to your own collection.';
    else
      insert into collections (owner, member_id) values (p_owner, auth.uid()) returning id into cid;
    end if;
  elsif not private.can_edit_collection(cid) then
    raise exception 'You can only upload to your own collection.';
  end if;

  if p_replace then delete from cards where collection_id = cid; end if;

  insert into cards (collection_id, binder_name, binder_type, name, set_code, set_name, collector_number, foil,
                     rarity, quantity, manabox_id, scryfall_id, purchase_price, misprint, altered, condition,
                     language, purchase_price_currency, added)
  select cid, coalesce(r.binder_name, ''), coalesce(r.binder_type, ''), coalesce(r.name, ''), coalesce(r.set_code, ''),
         coalesce(r.set_name, ''), coalesce(r.collector_number, ''), coalesce(nullif(r.foil, ''), 'normal'),
         coalesce(r.rarity, ''), greatest(coalesce(r.quantity, 1), 1), coalesce(r.manabox_id, ''),
         coalesce(r.scryfall_id, ''), coalesce(r.purchase_price, ''), coalesce(r.misprint, 'false'),
         coalesce(r.altered, 'false'), coalesce(r.condition, ''), coalesce(r.language, ''),
         coalesce(r.purchase_price_currency, ''), coalesce(r.added, '')
  from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
    binder_name text, binder_type text, name text, set_code text, set_name text, collector_number text, foil text,
    rarity text, quantity integer, manabox_id text, scryfall_id text, purchase_price text, misprint text,
    altered text, condition text, language text, purchase_price_currency text, added text);

  update collections set updated_at = now() where id = cid;
  return cid;
end;
$$;

-- === TRADES ===

-- Apply a trade in one step; it all happens or none of it does.
--   p_moves:   [{ "card_id": 1, "qty": 2, "to_collection": 5 }]  cards changing owner (only the owner changes)
--   p_removes: [{ "card_id": 1, "qty": 1 }]                       cards leaving the site's collections
--   p_adds:    [{ "collection_id": 5, ...card fields }]           cards arriving from outside
-- Cards can only leave a collection its owner (or an admin) controls; adds also need the caller to own that collection.
-- So in a trade between two members each one confirms the cards they give, and an admin can do both sides at once.
create or replace function public.complete_trade(p_moves jsonb default '[]', p_removes jsonb default '[]', p_adds jsonb default '[]')
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  m record;
  c cards%rowtype;
  moved int := 0; removed int := 0; added int := 0; missing int := 0;
  take int;
  src bigint;
  dest bigint;
begin
  if not private.is_member() then raise exception 'Sign in first.'; end if;

  for m in select * from jsonb_to_recordset(coalesce(p_moves, '[]'::jsonb)) as x(card_id bigint, qty int, to_collection bigint) loop
    select * into c from cards where id = m.card_id for update;
    if not found then missing := missing + coalesce(m.qty, 1); continue; end if;
    if not exists (select 1 from collections where id = m.to_collection) then raise exception 'Unknown collection %', m.to_collection; end if;
    if not private.can_edit_collection(c.collection_id) then
      raise exception 'You can only give away cards from your own collection.';
    end if;
    take := least(greatest(coalesce(m.qty, c.quantity), 1), c.quantity);
    missing := missing + greatest(coalesce(m.qty, take) - take, 0);
    src := c.collection_id;
    -- Merge into an identical row the receiver already has
    select id into dest from cards
      where collection_id = m.to_collection and id <> c.id and scryfall_id = c.scryfall_id and foil = c.foil
        and binder_name = c.binder_name and condition = c.condition and language = c.language
      order by id limit 1;
    if dest is not null then
      update cards set quantity = quantity + take where id = dest;
      if take = c.quantity then delete from cards where id = c.id;
      else update cards set quantity = quantity - take where id = c.id; end if;
    elsif take = c.quantity then
      update cards set collection_id = m.to_collection where id = c.id;
    else
      update cards set quantity = quantity - take where id = c.id;
      c.id := nextval(pg_get_serial_sequence('public.cards', 'id'));
      c.collection_id := m.to_collection;
      c.quantity := take;
      insert into cards overriding system value select c.*;
    end if;
    moved := moved + take;
    update collections set updated_at = now() where id in (src, m.to_collection);
  end loop;

  for m in select * from jsonb_to_recordset(coalesce(p_removes, '[]'::jsonb)) as x(card_id bigint, qty int) loop
    select * into c from cards where id = m.card_id for update;
    if not found then missing := missing + coalesce(m.qty, 1); continue; end if;
    if not private.can_edit_collection(c.collection_id) then raise exception 'You can only change your own collection.'; end if;
    take := least(greatest(coalesce(m.qty, c.quantity), 1), c.quantity);
    missing := missing + greatest(coalesce(m.qty, take) - take, 0);
    if take = c.quantity then delete from cards where id = c.id;
    else update cards set quantity = quantity - take where id = c.id; end if;
    removed := removed + take;
    update collections set updated_at = now() where id = c.collection_id;
  end loop;

  for m in select * from jsonb_to_recordset(coalesce(p_adds, '[]'::jsonb)) as x(
      collection_id bigint, binder_name text, binder_type text, name text, set_code text, set_name text,
      collector_number text, foil text, rarity text, quantity integer, manabox_id text, scryfall_id text,
      purchase_price text, misprint text, altered text, condition text, language text,
      purchase_price_currency text, added text) loop
    if not private.can_edit_collection(m.collection_id) then raise exception 'You can only change your own collection.'; end if;
    select id into dest from cards
      where collection_id = m.collection_id and scryfall_id = coalesce(m.scryfall_id, '')
        and foil = coalesce(nullif(m.foil, ''), 'normal') and binder_name = coalesce(m.binder_name, 'Trades')
        and condition = coalesce(m.condition, 'near_mint') and language = coalesce(m.language, 'en')
      order by id limit 1;
    if dest is not null then
      update cards set quantity = quantity + greatest(coalesce(m.quantity, 1), 1) where id = dest;
    else
    insert into cards (collection_id, binder_name, binder_type, name, set_code, set_name, collector_number, foil,
                       rarity, quantity, manabox_id, scryfall_id, purchase_price, misprint, altered, condition,
                       language, purchase_price_currency, added)
    values (m.collection_id, coalesce(m.binder_name, 'Trades'), coalesce(m.binder_type, 'binder'), coalesce(m.name, ''),
            coalesce(m.set_code, ''), coalesce(m.set_name, ''), coalesce(m.collector_number, ''),
            coalesce(nullif(m.foil, ''), 'normal'), coalesce(m.rarity, ''), greatest(coalesce(m.quantity, 1), 1),
            coalesce(m.manabox_id, ''), coalesce(m.scryfall_id, ''), coalesce(m.purchase_price, ''),
            coalesce(m.misprint, 'false'), coalesce(m.altered, 'false'), coalesce(m.condition, 'near_mint'),
            coalesce(m.language, 'en'), coalesce(m.purchase_price_currency, ''),
            coalesce(m.added, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
    end if;
    added := added + greatest(coalesce(m.quantity, 1), 1);
    update collections set updated_at = now() where id = m.collection_id;
  end loop;

  return jsonb_build_object('moved', moved, 'removed', removed, 'added', added, 'missing', missing);
end;
$$;

revoke all on function public.upload_collection_chunk(text, jsonb, boolean) from public, anon;
revoke all on function public.complete_trade(jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.upload_collection_chunk(text, jsonb, boolean) to authenticated;
grant execute on function public.complete_trade(jsonb, jsonb, jsonb) to authenticated;

-- Helpers: only the access rules (running as a signed-in user) may use them; the sign-up trigger runs on its own
revoke all on function private.is_member(), private.is_admin(), private.can_edit_collection(bigint), private.my_collection_ids(), private.handle_new_user() from public, anon, authenticated;
grant execute on function private.is_member(), private.is_admin(), private.can_edit_collection(bigint), private.my_collection_ids() to authenticated;

-- Old copies of the helpers from the first version of this script
drop function if exists public.can_edit_collection(bigint);
drop function if exists public.is_admin();
drop function if exists public.is_member();
drop function if exists public.handle_new_user();

-- === MAKE YOURSELF ADMIN ===
-- After you have signed in once, put your email below and run just this line:
-- update public.members set is_admin = true where email = 'you@example.com';
