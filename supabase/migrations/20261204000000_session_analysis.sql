-- Rehearsal analysis (spec F-30, §5; architecture §4, §5.3).
--
-- Once a recorded session's audio is confirmed in storage, confirm_session_audio() queues one
-- `analyze_session` job. The worker runs three stages and writes results as each finishes, so
-- the processing screen can show what's ready early:
--   timing   slide timing and total time (no external calls)
--   speech   ElevenLabs transcription, voice analysis (pitch, loudness), speech metrics
--   coaching Claude content check (rubric coverage, structure), scores, moments, feedback
-- Everything here is written only by the worker (service role); owners can read their rows.

-- ---------------------------------------------------------------------------
-- Progress of one session's analysis (one row per session).
-- ---------------------------------------------------------------------------
create table public.session_analysis (
  session_id uuid primary key references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null default 'queued' check (status in ('queued', 'running', 'ready', 'failed')),
  -- {"timing": s, "speech": s, "coaching": s}, s in pending/running/done/failed.
  stages jsonb not null default '{"timing": "pending", "speech": "pending", "coaching": "pending"}'
    check (jsonb_typeof(stages) = 'object'),
  -- Why it failed, as a short code the app maps to a message (e.g. no_speech, transcribe_failed).
  error_code text check (char_length(error_code) <= 60),
  scoring_version text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger session_analysis_set_updated_at
  before update on public.session_analysis
  for each row execute function public.set_updated_at();

alter table public.session_analysis enable row level security;

create policy "session analysis: owner can read" on public.session_analysis
  for select to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Raw analysis data (kept so scores can be recomputed for a new scoring version).
-- ---------------------------------------------------------------------------

-- words: [{"w": text, "s": start_s, "e": end_s, "c": confidence 0..1, "f": filler kind|null}]
create table public.transcripts (
  session_id uuid primary key references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  text text not null,
  words jsonb not null check (jsonb_typeof(words) = 'array'),
  language_code text,
  provider text not null check (char_length(provider) <= 40),
  model text not null check (char_length(model) <= 80),
  audio_seconds numeric(8, 2),
  created_at timestamptz not null default now()
);

alter table public.transcripts enable row level security;

create policy "transcripts: owner can read" on public.transcripts
  for select to authenticated using ((select auth.uid()) = user_id);

-- f0: semitones re 100 Hz (null when unvoiced); intensity: dB. One value every hop_ms.
create table public.prosody_tracks (
  session_id uuid primary key references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  hop_ms integer not null check (hop_ms between 5 and 1000),
  f0 jsonb not null check (jsonb_typeof(f0) = 'array'),
  intensity jsonb not null check (jsonb_typeof(intensity) = 'array'),
  created_at timestamptz not null default now()
);

alter table public.prosody_tracks enable row level security;

create policy "prosody tracks: owner can read" on public.prosody_tracks
  for select to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Results. Replaced as a whole each time a session is (re)scored.
-- ---------------------------------------------------------------------------

-- One row per metric, and per slide where relevant (slide_index set).
create table public.metrics (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  key text not null check (char_length(key) <= 60),
  value numeric,
  -- 0..100 on the scoring curve; null for advisory metrics.
  score numeric check (score between 0 and 100),
  quality text not null default 'ok' check (quality in ('ok', 'low')),
  slide_index integer check (slide_index >= 1),
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object'),
  scoring_version text not null
);

create unique index metrics_session_key_idx
  on public.metrics (session_id, key, coalesce(slide_index, 0));

alter table public.metrics enable row level security;

create policy "metrics: owner can read" on public.metrics
  for select to authenticated using ((select auth.uid()) = user_id);

-- One row per category plus 'overall'. status: ok, excluded (not measured, e.g. body language
-- before tracking ships or in audio-only runs), low_confidence (shown, not counted).
create table public.scores (
  session_id uuid not null references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  category text not null
    check (category in ('voice', 'language', 'body', 'content', 'timing', 'overall')),
  value numeric check (value between 0 and 100),
  status text not null default 'ok' check (status in ('ok', 'excluded', 'low_confidence')),
  scoring_version text not null,
  primary key (session_id, category)
);

alter table public.scores enable row level security;

create policy "scores: owner can read" on public.scores
  for select to authenticated using ((select auth.uid()) = user_id);

-- Moments to review (positive and needs-work), at a time in the talk.
create table public.moments (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  t_ms integer not null check (t_ms >= 0),
  end_ms integer check (end_ms >= t_ms),
  kind text not null check (char_length(kind) <= 40),
  polarity text not null check (polarity in ('positive', 'needs_work')),
  slide_index integer check (slide_index >= 1),
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object')
);

create index moments_session_idx on public.moments (session_id, t_ms);

alter table public.moments enable row level security;

create policy "moments: owner can read" on public.moments
  for select to authenticated using ((select auth.uid()) = user_id);

-- Claude's structured output: content (rubric coverage, structure) and the overview
-- (summary, strengths, focus areas). Either may be null if that call failed.
create table public.feedback (
  session_id uuid primary key references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  content jsonb,
  content_prompt_version text,
  overview jsonb,
  overview_prompt_version text,
  model text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger feedback_set_updated_at
  before update on public.feedback
  for each row execute function public.set_updated_at();

alter table public.feedback enable row level security;

create policy "feedback: owner can read" on public.feedback
  for select to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Queue the analysis (idempotent: one analysis row and one job per session).
-- ---------------------------------------------------------------------------
create or replace function public.queue_session_analysis(p_session_id uuid, p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.session_analysis (session_id, user_id)
  values (p_session_id, p_user_id)
  on conflict (session_id) do nothing;
  if not found then
    return false;
  end if;
  insert into public.jobs (user_id, kind, payload)
  values (p_user_id, 'analyze_session', jsonb_build_object('session_id', p_session_id));
  update public.sessions set status = 'analyzing' where id = p_session_id and status = 'recorded';
  return true;
end;
$$;

-- Internal only: called from confirm_session_audio() below.
revoke all on function public.queue_session_analysis(uuid, uuid) from public, anon, authenticated;

-- Same as before, plus: queue the analysis once the audio is confirmed.
create or replace function public.confirm_session_audio(p_session_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_media public.session_media%rowtype;
  v_status text;
  v_bytes bigint;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select m.* into v_media from public.session_media m
   where m.session_id = p_session_id and m.user_id = v_uid
   for update;
  if not found then
    raise exception 'session not found' using errcode = '22023';
  end if;
  select status into v_status from public.sessions where id = p_session_id;

  if v_media.audio_status <> 'uploading' then
    -- Already confirmed (a retry): make sure the analysis was queued.
    if v_media.audio_status = 'ready' and v_status = 'recorded' then
      perform public.queue_session_analysis(p_session_id, v_uid);
    end if;
    return v_media.audio_status;
  end if;
  if v_status in ('recording', 'too_short') then
    raise exception 'session is not ready for audio' using errcode = '22023';
  end if;

  select (o.metadata->>'size')::bigint into v_bytes from storage.objects o
   where o.bucket_id = 'recordings' and o.name = v_media.audio_path;
  if v_bytes is null or v_bytes = 0 then
    raise exception 'audio not uploaded' using errcode = '22023';
  end if;

  update public.session_media
     set audio_status = 'ready', audio_bytes = v_bytes
   where session_id = p_session_id;
  if v_status = 'recorded' then
    perform public.queue_session_analysis(p_session_id, v_uid);
  end if;
  return 'ready';
end;
$$;

revoke all on function public.confirm_session_audio(uuid) from public, anon;
grant execute on function public.confirm_session_audio(uuid) to authenticated;

-- "Try again" after a failed analysis: requeues the same session (completed stages are reused).
create or replace function public.retry_session_analysis(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_analysis public.session_analysis%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  select * into v_analysis from public.session_analysis
   where session_id = p_session_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'analysis not found' using errcode = '22023';
  end if;
  if v_analysis.status <> 'failed' then
    return;
  end if;
  update public.session_analysis
     set status = 'queued', error_code = null, finished_at = null
   where session_id = p_session_id;
  update public.sessions set status = 'analyzing' where id = p_session_id;
  insert into public.jobs (user_id, kind, payload)
  values (v_uid, 'analyze_session', jsonb_build_object('session_id', p_session_id));
end;
$$;

revoke all on function public.retry_session_analysis(uuid) from public, anon;
grant execute on function public.retry_session_analysis(uuid) to authenticated;

-- Sessions recorded before analysis existed: queue those whose audio is already confirmed.
select public.queue_session_analysis(s.id, s.user_id)
  from public.sessions s
  join public.session_media m on m.session_id = s.id
 where s.status = 'recorded' and m.audio_status = 'ready';
