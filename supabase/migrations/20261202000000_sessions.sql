-- Rehearsal sessions (spec F-20–F-25; architecture §4 and §5.2).
--
-- Flow: the setup screen calls start_session() → a `sessions` row in status 'recording' plus the
-- pre-session confidence check-in → the live screen tracks slide changes and pauses locally →
-- finish_session() stores the slide timeline and the duration. Talks under one minute are kept
-- as 'too_short' and never scored. Recording, upload and analysis (F-30, F-31) add later states.

create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  deck_id uuid not null references public.decks (id) on delete cascade,
  script_id uuid references public.scripts (id) on delete set null,
  type text not null check (type in ('full', 'range', 'qa', 'practice')),
  slide_from integer check (slide_from >= 1),
  slide_to integer check (slide_to >= slide_from),
  -- Session options (F-21): {"script": "full"|"keywords"|"hidden", "show_camera": bool,
  -- "save_video": bool}. Device choices stay in the browser.
  settings jsonb not null default '{}' check (jsonb_typeof(settings) = 'object'),
  audio_only boolean not null default false,
  -- The talk's time limit when it started (the project's limit may change later).
  time_limit_s integer not null check (time_limit_s between 60 and 900),
  status text not null default 'recording'
    check (status in ('recording', 'recorded', 'too_short', 'analyzing', 'ready', 'failed')),
  -- Speaking time, excluding pauses.
  duration_s integer check (duration_s between 0 and 1200),
  ended_by text check (ended_by in ('user', 'time_limit')),
  scoring_version text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index sessions_project_idx on public.sessions (project_id, started_at desc);

create trigger sessions_set_updated_at
  before update on public.sessions
  for each row execute function public.set_updated_at();

alter table public.sessions enable row level security;

create policy "sessions: owner can read" on public.sessions
  for select to authenticated using ((select auth.uid()) = user_id);
-- Written only through the functions below and by the worker.

create table public.session_checkins (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  session_id uuid not null references public.sessions (id) on delete cascade,
  phase text not null check (phase in ('pre', 'post')),
  confidence smallint not null check (confidence between 1 and 5),
  created_at timestamptz not null default now(),
  unique (session_id, phase)
);

alter table public.session_checkins enable row level security;

create policy "session checkins: owner can read" on public.session_checkins
  for select to authenticated using ((select auth.uid()) = user_id);

-- Slide timeline. t_ms counts speaking time from the start of the recording, so it lines up
-- with the audio (which pauses when the rehearsal pauses).
create table public.slide_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  session_id uuid not null references public.sessions (id) on delete cascade,
  t_ms integer not null check (t_ms between 0 and 1200000),
  slide_index integer not null check (slide_index >= 1),
  kind text not null check (kind in ('enter', 'pause', 'resume'))
);

create index slide_events_session_idx on public.slide_events (session_id, t_ms);

alter table public.slide_events enable row level security;

create policy "slide events: owner can read" on public.slide_events
  for select to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Start a rehearsal. Checks the project, its slides and the range; stores the pre check-in.
-- ---------------------------------------------------------------------------
create or replace function public.start_session(
  p_project_id uuid,
  p_type text,
  p_slide_from integer,
  p_slide_to integer,
  p_settings jsonb,
  p_audio_only boolean,
  p_confidence integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_project public.projects%rowtype;
  v_deck public.decks%rowtype;
  v_script uuid;
  v_settings jsonb;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_project from public.projects where id = p_project_id and user_id = v_uid;
  if not found then
    raise exception 'project not found' using errcode = '22023';
  end if;
  if p_type not in ('full', 'range') then
    raise exception 'unsupported session type' using errcode = '22023';
  end if;
  if p_confidence is null or p_confidence not between 1 and 5 then
    raise exception 'confidence must be 1 to 5' using errcode = '22023';
  end if;

  select * into v_deck from public.decks
   where project_id = p_project_id and status = 'ready'
   order by version desc limit 1;
  if not found then
    raise exception 'slides are not ready' using errcode = '22023';
  end if;
  if p_type = 'range' and (
    p_slide_from is null or p_slide_to is null
    or p_slide_from < 1 or p_slide_to > v_deck.page_count or p_slide_from > p_slide_to
  ) then
    raise exception 'invalid slide range' using errcode = '22023';
  end if;

  -- Keep only known options, with safe defaults.
  v_settings := jsonb_build_object(
    'script', case when p_settings->>'script' in ('full', 'keywords', 'hidden')
                   then p_settings->>'script' else 'keywords' end,
    'show_camera', coalesce((p_settings->>'show_camera')::boolean, false),
    'save_video', not coalesce(p_audio_only, false)
                  and coalesce((p_settings->>'save_video')::boolean, true)
  );

  select id into v_script from public.scripts
   where project_id = p_project_id and deck_id = v_deck.id and status = 'ready'
   order by version desc limit 1;

  insert into public.sessions (user_id, project_id, deck_id, script_id, type, slide_from,
                               slide_to, settings, audio_only, time_limit_s)
  values (v_uid, p_project_id, v_deck.id, v_script, p_type,
          case when p_type = 'range' then p_slide_from end,
          case when p_type = 'range' then p_slide_to end,
          v_settings, coalesce(p_audio_only, false), v_project.time_limit_s)
  returning id into v_id;

  insert into public.session_checkins (user_id, session_id, phase, confidence)
  values (v_uid, v_id, 'pre', p_confidence);

  return v_id;
end;
$$;

revoke all on function public.start_session(uuid, text, integer, integer, jsonb, boolean, integer)
  from public, anon;
grant execute on function public.start_session(uuid, text, integer, integer, jsonb, boolean, integer)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Finish a rehearsal: store the slide timeline and speaking time. Safe to call twice (the
-- second call does nothing). Under one minute → 'too_short' (never scored).
-- p_events: [{"t_ms": 0, "slide": 1, "kind": "enter"}, ...]
-- ---------------------------------------------------------------------------
create or replace function public.finish_session(
  p_session_id uuid,
  p_duration_ms integer,
  p_ended_by text,
  p_events jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_session public.sessions%rowtype;
  v_pages integer;
  v_max_ms integer;
  v_status text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_session from public.sessions
   where id = p_session_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'session not found' using errcode = '22023';
  end if;
  if v_session.status <> 'recording' then
    return v_session.status;
  end if;
  if p_ended_by not in ('user', 'time_limit') then
    raise exception 'invalid ended_by' using errcode = '22023';
  end if;
  if jsonb_typeof(p_events) <> 'array' or jsonb_array_length(p_events) > 5000 then
    raise exception 'invalid events' using errcode = '22023';
  end if;

  select page_count into v_pages from public.decks where id = v_session.deck_id;
  -- A little grace past the limit for the final flush.
  v_max_ms := least(v_session.time_limit_s * 1000 + 5000, 1200000);

  insert into public.slide_events (user_id, session_id, t_ms, slide_index, kind)
  select v_uid, p_session_id, (e->>'t_ms')::integer, (e->>'slide')::integer, e->>'kind'
    from jsonb_array_elements(p_events) e
   where (e->>'t_ms')::integer between 0 and v_max_ms
     and (e->>'slide')::integer between 1 and coalesce(v_pages, 1)
     and e->>'kind' in ('enter', 'pause', 'resume');

  v_status := case when coalesce(p_duration_ms, 0) < 60000 then 'too_short' else 'recorded' end;
  update public.sessions
     set status = v_status,
         duration_s = least(greatest(coalesce(p_duration_ms, 0), 0), v_max_ms) / 1000,
         ended_by = p_ended_by,
         finished_at = now()
   where id = p_session_id;
  return v_status;
end;
$$;

revoke all on function public.finish_session(uuid, integer, text, jsonb) from public, anon;
grant execute on function public.finish_session(uuid, integer, text, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Post-session confidence check-in (shown while the report is prepared).
-- ---------------------------------------------------------------------------
create or replace function public.record_checkin(
  p_session_id uuid,
  p_phase text,
  p_confidence integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_phase not in ('pre', 'post') or p_confidence is null or p_confidence not between 1 and 5 then
    raise exception 'invalid check-in' using errcode = '22023';
  end if;
  if not exists (select 1 from public.sessions where id = p_session_id and user_id = v_uid) then
    raise exception 'session not found' using errcode = '22023';
  end if;
  insert into public.session_checkins (user_id, session_id, phase, confidence)
  values (v_uid, p_session_id, p_phase, p_confidence)
  on conflict (session_id, phase) do update set confidence = excluded.confidence;
end;
$$;

revoke all on function public.record_checkin(uuid, text, integer) from public, anon;
grant execute on function public.record_checkin(uuid, text, integer) to authenticated;
