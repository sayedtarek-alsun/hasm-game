-- «مين يقدر يحسم؟» — سكيما Supabase للنسخة العامة
-- شغّل الملف ده كله مرة واحدة في Supabase: SQL Editor > New query > الصق > Run
--
-- نموذج الأمان باختصار (اقراه قبل النشر):
-- * اللعب ضيف من غير حسابات: كل لاعب بياخد توكن سري عشوائي (player_token)
--   والمشرف بياخد توكن مشرف (host_token). التوكنات دي مش بتتقرأ من الجداول
--   (محجوبة بصلاحيات الأعمدة)، وكل عملية كتابة بتعدي على دالة RPC بتتحقق منها.
-- * حالة المباراة محفوظة في السيرفر (rooms.state) فالماتش بيكمل بعد تحديث
--   الصفحة أو نشر نسخة جديدة. المتصفح بيحتفظ بس بتوكن الرجوع.
-- * الإجابات في جدول answers ومحدش يقدر يقراها مباشرة؛ بتظهر بس وقت الكشف
--   عن طريق دالة المشرف. تكرار الإجابة ممنوع بقيد unique.
-- * حدود النموذج بصراحة: كود الغرفة هو مفتاح الدخول، فاللي معاه الكود يقدر
--   يدخل كضيف. بنك الأسئلة موجود في ملفات الموقع، فلاعب مصرّ على الغش يقدر
--   يدور على الإجابات في الكود. ده مناسب للعب بين الصحاب، مش لبطولات بجوائز.
-- * مفتاح anon آمن للنشر في الموقع. مفتاح service_role سري تمامًا: ما يتحطش
--   في الموقع ولا يتبعت لحد أبدًا.

create extension if not exists pgcrypto;

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  host_player_id uuid,
  host_token uuid not null default gen_random_uuid(),
  state jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 30),
  avatar text not null default '🦁',
  token uuid not null default gen_random_uuid(),
  is_host boolean not null default false,
  joined_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create index if not exists players_room_idx on public.players(room_id);

create table if not exists public.answers (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_index int not null,
  match_no int not null default 0,
  player_id uuid not null references public.players(id) on delete cascade,
  choice int,
  reason text check (char_length(coalesce(reason,'')) <= 500),
  created_at timestamptz not null default now(),
  unique (room_id, match_no, round_index, player_id)
);
create index if not exists answers_room_round_idx on public.answers(room_id, match_no, round_index);

create table if not exists public.votes (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  round_index int not null,
  match_no int not null default 0,
  voter_id uuid not null references public.players(id) on delete cascade,
  target_id uuid not null,
  created_at timestamptz not null default now(),
  unique (room_id, match_no, round_index, voter_id)
);

create table if not exists public.reactions (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  player_id uuid,
  emoji text not null check (char_length(emoji) <= 8),
  created_at timestamptz not null default now()
);
create index if not exists reactions_room_idx on public.reactions(room_id, created_at desc);

alter table public.rooms enable row level security;
alter table public.players enable row level security;
alter table public.answers enable row level security;
alter table public.votes enable row level security;
alter table public.reactions enable row level security;

-- القراءة العامة: الغرف واللاعبين وردود الفعل بس، ومن غير أعمدة التوكنات
revoke all on public.rooms, public.players, public.answers, public.votes, public.reactions from anon, authenticated;
grant select (id, code, host_player_id, state, created_at, updated_at) on public.rooms to anon, authenticated;
grant select (id, room_id, name, avatar, is_host, joined_at, last_seen) on public.players to anon, authenticated;
grant select, insert on public.reactions to anon, authenticated;

drop policy if exists rooms_read on public.rooms;
create policy rooms_read on public.rooms for select using (true);
drop policy if exists players_read on public.players;
create policy players_read on public.players for select using (true);
drop policy if exists reactions_read on public.reactions;
create policy reactions_read on public.reactions for select using (true);
drop policy if exists reactions_insert on public.reactions;
create policy reactions_insert on public.reactions for insert with check (true);
-- answers و votes: مفيش سياسات قراءة/كتابة مباشرة، الكل بيعدي على الـ RPCs

-- ---------- دوال RPC (security definer، بتتحقق من التوكنات) ----------
create or replace function public.create_room(p_name text, p_avatar text, p_state jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_code text; v_room rooms; v_player players;
begin
  loop
    v_code := upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));
    exit when not exists (select 1 from rooms where code = v_code);
  end loop;
  insert into rooms (code, state) values (v_code, p_state) returning * into v_room;
  insert into players (room_id, name, avatar, is_host)
    values (v_room.id, left(p_name,30), coalesce(nullif(p_avatar,''),'🦁'), true)
    returning * into v_player;
  update rooms set host_player_id = v_player.id where id = v_room.id;
  return jsonb_build_object('code', v_code, 'roomId', v_room.id,
    'playerId', v_player.id, 'playerToken', v_player.token, 'hostToken', v_room.host_token);
end $$;

create or replace function public.join_room(p_code text, p_name text, p_avatar text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms; v_player players;
begin
  select * into v_room from rooms where code = upper(p_code);
  if not found then raise exception 'room_not_found'; end if;
  insert into players (room_id, name, avatar)
    values (v_room.id, left(p_name,30), coalesce(nullif(p_avatar,''),'🦁'))
    returning * into v_player;
  update rooms set updated_at = now() where id = v_room.id;
  return jsonb_build_object('code', v_room.code, 'roomId', v_room.id,
    'playerId', v_player.id, 'playerToken', v_player.token);
end $$;

create or replace function public.rejoin_room(p_code text, p_player_id uuid, p_token uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms; v_player players;
begin
  select * into v_room from rooms where code = upper(p_code);
  if not found then raise exception 'room_not_found'; end if;
  select * into v_player from players
    where id = p_player_id and room_id = v_room.id and token = p_token;
  if not found then raise exception 'bad_token'; end if;
  update players set last_seen = now() where id = v_player.id;
  return jsonb_build_object('ok', true, 'isHost', v_player.is_host);
end $$;

create or replace function public.host_update_state(p_code text, p_host_token uuid, p_state jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms;
begin
  select * into v_room from rooms where code = upper(p_code) and host_token = p_host_token;
  if not found then raise exception 'not_host'; end if;
  update rooms set state = p_state, updated_at = now() where id = v_room.id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.submit_answer(
  p_code text, p_player_id uuid, p_token uuid,
  p_match_no int, p_round_index int, p_choice int, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms; v_inserted int;
begin
  select * into v_room from rooms where code = upper(p_code);
  if not found then raise exception 'room_not_found'; end if;
  if not exists (select 1 from players where id = p_player_id and room_id = v_room.id and token = p_token)
    then raise exception 'bad_token'; end if;
  insert into answers (room_id, match_no, round_index, player_id, choice, reason)
    values (v_room.id, p_match_no, p_round_index, p_player_id, p_choice, left(coalesce(p_reason,''),500))
    on conflict (room_id, match_no, round_index, player_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 1 then
    update rooms set state = jsonb_set(state, '{answeredIds}',
      coalesce(state->'answeredIds','[]'::jsonb) || to_jsonb(p_player_id::text)),
      updated_at = now() where id = v_room.id;
  end if;
  return jsonb_build_object('ok', true, 'alreadyAnswered', v_inserted = 0);
end $$;

create or replace function public.reveal_answers(p_code text, p_host_token uuid, p_match_no int, p_round_index int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms; v_result jsonb;
begin
  select * into v_room from rooms where code = upper(p_code) and host_token = p_host_token;
  if not found then raise exception 'not_host'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'playerId', player_id, 'choice', choice, 'reason', reason,
      'at', extract(epoch from created_at) * 1000) order by created_at), '[]'::jsonb)
    into v_result
    from answers where room_id = v_room.id and match_no = p_match_no and round_index = p_round_index;
  return v_result;
end $$;

create or replace function public.submit_vote(
  p_code text, p_player_id uuid, p_token uuid,
  p_match_no int, p_round_index int, p_target_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms; v_inserted int;
begin
  select * into v_room from rooms where code = upper(p_code);
  if not found then raise exception 'room_not_found'; end if;
  if not exists (select 1 from players where id = p_player_id and room_id = v_room.id and token = p_token)
    then raise exception 'bad_token'; end if;
  insert into votes (room_id, match_no, round_index, voter_id, target_id)
    values (v_room.id, p_match_no, p_round_index, p_player_id, p_target_id)
    on conflict (room_id, match_no, round_index, voter_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 1 then
    update rooms set state = jsonb_set(state, '{votedIds}',
      coalesce(state->'votedIds','[]'::jsonb) || to_jsonb(p_player_id::text)),
      updated_at = now() where id = v_room.id;
  end if;
  return jsonb_build_object('ok', true, 'alreadyVoted', v_inserted = 0);
end $$;

create or replace function public.reveal_votes(p_code text, p_host_token uuid, p_match_no int, p_round_index int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms; v_result jsonb;
begin
  select * into v_room from rooms where code = upper(p_code) and host_token = p_host_token;
  if not found then raise exception 'not_host'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('voterId', voter_id, 'targetId', target_id)), '[]'::jsonb)
    into v_result
    from votes where room_id = v_room.id and match_no = p_match_no and round_index = p_round_index;
  return v_result;
end $$;

create or replace function public.submit_defense(
  p_code text, p_player_id uuid, p_token uuid, p_entry jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room rooms;
begin
  select * into v_room from rooms where code = upper(p_code);
  if not found then raise exception 'room_not_found'; end if;
  if not exists (select 1 from players where id = p_player_id and room_id = v_room.id and token = p_token)
    then raise exception 'bad_token'; end if;
  if exists (select 1 from jsonb_array_elements(coalesce(v_room.state->'defenses','[]'::jsonb)) e
             where e->>'playerId' = p_player_id::text)
    then return jsonb_build_object('ok', true, 'alreadySubmitted', true); end if;
  update rooms set state = jsonb_set(
    jsonb_set(state, '{defenses}',
      coalesce(state->'defenses','[]'::jsonb) || jsonb_build_array(p_entry)),
    '{clipPaths}',
    coalesce(state->'clipPaths','[]'::jsonb) ||
      case when p_entry ? 'path' then jsonb_build_array(p_entry->>'path') else '[]'::jsonb end),
    updated_at = now() where id = v_room.id;
  return jsonb_build_object('ok', true, 'alreadySubmitted', false);
end $$;

grant execute on function public.create_room(text,text,jsonb),
  public.join_room(text,text,text),
  public.rejoin_room(text,uuid,uuid),
  public.host_update_state(text,uuid,jsonb),
  public.submit_answer(text,uuid,uuid,int,int,int,text),
  public.reveal_answers(text,uuid,int,int),
  public.submit_vote(text,uuid,uuid,int,int,uuid),
  public.reveal_votes(text,uuid,int,int),
  public.submit_defense(text,uuid,uuid,jsonb)
to anon, authenticated;

-- ---------- Realtime ----------
alter publication supabase_realtime add table public.rooms;
alter publication supabase_realtime add table public.players;
alter publication supabase_realtime add table public.reactions;

-- ---------- Storage: تسجيلات الدفاع الصوتي ----------
insert into storage.buckets (id, name, public)
values ('defense-clips', 'defense-clips', true)
on conflict (id) do nothing;

-- المسار بيبقى: <كود الغرفة>/<رقم المباراة>-<رقم الجولة>-<رقم اللاعب>.webm
-- التسجيلات بتتمسح من التطبيق عند انتهاء المباراة.
drop policy if exists defense_clips_read on storage.objects;
create policy defense_clips_read on storage.objects for select
  using (bucket_id = 'defense-clips');
drop policy if exists defense_clips_insert on storage.objects;
create policy defense_clips_insert on storage.objects for insert
  with check (bucket_id = 'defense-clips');
drop policy if exists defense_clips_delete on storage.objects;
create policy defense_clips_delete on storage.objects for delete
  using (bucket_id = 'defense-clips');
