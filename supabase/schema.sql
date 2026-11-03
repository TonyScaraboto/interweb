-- Rode este arquivo uma vez no Supabase: SQL Editor → New query → Run.
-- Cria o perfil pesquisável, os pedidos de amizade e as mensagens diretas.

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null,
  created_at timestamptz not null default now()
);

alter table public.profiles add column if not exists connected boolean not null default true;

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
  body text,
  kind text not null default 'text',
  media_path text,
  created_at timestamptz not null default now(),
  constraint direct_messages_body_check check (body is null or char_length(body) between 1 and 500),
  constraint direct_messages_payload_check check (
    (kind = 'text' and media_path is null and body is not null)
    or (kind in ('image', 'audio', 'video') and media_path is not null)
  ),
  check (sender <> recipient)
);

create index if not exists direct_messages_pair on public.direct_messages (sender, recipient, created_at desc);

-- Bancos já criados: libera foto, áudio e vídeo sem quebrar as mensagens de texto.
alter table public.direct_messages add column if not exists kind text not null default 'text';
alter table public.direct_messages add column if not exists media_path text;
alter table public.direct_messages alter column body drop not null;
alter table public.direct_messages drop constraint if exists direct_messages_body_check;
alter table public.direct_messages drop constraint if exists direct_messages_payload_check;
alter table public.direct_messages add constraint direct_messages_body_check check (body is null or char_length(body) between 1 and 500);
alter table public.direct_messages add constraint direct_messages_payload_check check (
  (kind = 'text' and media_path is null and body is not null)
  or (kind in ('image', 'audio', 'video') and media_path is not null)
);

-- Apagar remove a linha para os dois. Ocultações antigas continuam valendo só para quem apertou.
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

drop policy if exists "dm delete participant" on public.direct_messages;
create policy "dm delete participant" on public.direct_messages
  for delete to authenticated
  using (sender = auth.uid() or recipient = auth.uid());

drop policy if exists "hides own" on public.message_hides;
create policy "hides own" on public.message_hides
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "dm insert friend" on public.direct_messages;
create policy "dm insert friend" on public.direct_messages
  for insert to authenticated with check (
    sender = auth.uid()
    and (
      (kind = 'text' and media_path is null)
      or (
        kind in ('image', 'audio', 'video')
        and media_path like (auth.uid()::text || '/%')
      )
    )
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

-- Arquivos ficam privados. Quem não participa da conversa não consegue ler.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-media',
  'chat-media',
  false,
  26214400,
  array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm','video/quicktime','audio/webm','audio/mpeg','audio/mp4','audio/ogg','audio/wav','audio/x-wav','audio/aac']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "chat media upload own" on storage.objects;
create policy "chat media upload own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'chat-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "chat media delete participants" on storage.objects;
create policy "chat media delete participants" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'chat-media'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or exists (
        select 1 from public.direct_messages m
        where m.media_path = name
          and (m.sender = auth.uid() or m.recipient = auth.uid())
      )
    )
  );

drop policy if exists "chat media read participants" on storage.objects;
create policy "chat media read participants" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'chat-media'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or exists (
        select 1 from public.direct_messages m
        where m.media_path = name
          and (m.sender = auth.uid() or m.recipient = auth.uid())
      )
    )
  );

-- Aviso no aparelho mesmo com o interweb fechado. O servidor só lê o destino de um amigo aceito.
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;

drop policy if exists "push own" on public.push_subscriptions;
create policy "push own" on public.push_subscriptions
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create or replace function public.friend_push_subscriptions(other_id uuid)
returns table (endpoint text, p256dh text, auth text)
language sql
security definer
set search_path = public
as $$
  select s.endpoint, s.p256dh, s.auth
  from public.push_subscriptions s
  where s.user_id = other_id
    and exists (
      select 1 from public.friendships f
      where f.status = 'accepted'
        and (
          (f.requester = auth.uid() and f.addressee = other_id)
          or (f.addressee = auth.uid() and f.requester = other_id)
        )
    );
$$;

create or replace function public.drop_push_endpoint(target text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.push_subscriptions
  where endpoint = target
    and (
      user_id = auth.uid()
      or exists (
        select 1 from public.friendships f
        where f.status = 'accepted'
          and (
            (f.requester = auth.uid() and f.addressee = push_subscriptions.user_id)
            or (f.addressee = auth.uid() and f.requester = push_subscriptions.user_id)
          )
      )
    );
end;
$$;

revoke all on function public.friend_push_subscriptions(uuid) from public;
grant execute on function public.friend_push_subscriptions(uuid) to authenticated;
revoke all on function public.drop_push_endpoint(text) from public;
grant execute on function public.drop_push_endpoint(text) to authenticated;
