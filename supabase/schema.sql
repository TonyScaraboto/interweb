-- Rode este arquivo uma vez no Supabase: SQL Editor → New query → Run.
-- Cria o perfil pesquisável, os pedidos de amizade e as mensagens diretas.

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null,
  created_at timestamptz not null default now()
);

create unique index if not exists profiles_username_lower on public.profiles (lower(username));

create table if not exists public.friendships (
  id uuid primary key default gen_random_uuid(),
  requester uuid not null references public.profiles (id) on delete cascade,
  addressee uuid not null references public.profiles (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted')),
  created_at timestamptz not null default now(),
  unique (requester, addressee),
  check (requester <> addressee)
);

create table if not exists public.direct_messages (
  id uuid primary key default gen_random_uuid(),
  sender uuid not null references public.profiles (id) on delete cascade,
  recipient uuid not null references public.profiles (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 500),
  created_at timestamptz not null default now(),
  check (sender <> recipient)
);

create index if not exists direct_messages_pair on public.direct_messages (sender, recipient, created_at desc);

-- Mensagem apagada some só para quem apertou. A outra pessoa continua vendo.
create table if not exists public.message_hides (
  user_id uuid not null references public.profiles (id) on delete cascade,
  message_id uuid not null references public.direct_messages (id) on delete cascade,
  primary key (user_id, message_id)
);

alter table public.profiles enable row level security;
alter table public.friendships enable row level security;
alter table public.direct_messages enable row level security;
alter table public.message_hides enable row level security;

drop policy if exists "profiles read" on public.profiles;
create policy "profiles read" on public.profiles
  for select to authenticated using (true);

drop policy if exists "profiles insert own" on public.profiles;
create policy "profiles insert own" on public.profiles
  for insert to authenticated with check (id = auth.uid());

drop policy if exists "profiles update own" on public.profiles;
create policy "profiles update own" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "friendships read involved" on public.friendships;
create policy "friendships read involved" on public.friendships
  for select to authenticated using (requester = auth.uid() or addressee = auth.uid());

drop policy if exists "friendships insert pending" on public.friendships;
create policy "friendships insert pending" on public.friendships
  for insert to authenticated with check (requester = auth.uid() and status = 'pending');

drop policy if exists "friendships accept" on public.friendships;
create policy "friendships accept" on public.friendships
  for update to authenticated
  using (addressee = auth.uid() and status = 'pending')
  with check (addressee = auth.uid() and status = 'accepted');

drop policy if exists "friendships delete involved" on public.friendships;
create policy "friendships delete involved" on public.friendships
  for delete to authenticated using (requester = auth.uid() or addressee = auth.uid());

drop policy if exists "dm read own" on public.direct_messages;
create policy "dm read own" on public.direct_messages
  for select to authenticated using (sender = auth.uid() or recipient = auth.uid());

drop policy if exists "hides own" on public.message_hides;
create policy "hides own" on public.message_hides
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "dm insert friend" on public.direct_messages;
create policy "dm insert friend" on public.direct_messages
  for insert to authenticated with check (
    sender = auth.uid()
    and exists (
      select 1 from public.friendships f
      where f.status = 'accepted'
        and (
          (f.requester = auth.uid() and f.addressee = recipient)
          or (f.addressee = auth.uid() and f.requester = recipient)
        )
    )
  );

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  base text;
  candidate text;
  n int := 0;
begin
  base := left(coalesce(nullif(btrim(new.raw_user_meta_data->>'username'), ''), split_part(new.email, '@', 1), 'usuario'), 20);
  candidate := base;
  while exists (select 1 from public.profiles where lower(username) = lower(candidate)) loop
    n := n + 1;
    candidate := left(base, 17) || (n + 1);
    exit when n > 30;
  end loop;
  insert into public.profiles (id, username)
  values (new.id, candidate)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
