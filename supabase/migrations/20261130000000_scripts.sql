-- AI-drafted scripts (spec F-16; the editor is F-17, gesture cues F-18).
--
-- Flow: the user asks for a draft → request_script() creates a `scripts` row (a new version
-- each time) and queues `generate_script` → the worker writes one `script_segments` row per
-- slide and marks the script ready. Earlier versions are kept.

create table public.scripts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  deck_id uuid not null references public.decks (id) on delete cascade,
  rubric_id uuid references public.rubrics (id) on delete set null,
  version integer not null,
  style text not null check (style in ('key_points', 'full')),
  tone text not null check (tone in ('formal', 'conversational')),
  status text not null default 'generating' check (status in ('generating', 'ready', 'failed')),
  error_code text,
  model text,
  prompt_version text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, version)
);

create index scripts_project_idx on public.scripts (project_id, version desc);

create trigger scripts_set_updated_at
  before update on public.scripts
  for each row execute function public.set_updated_at();

alter table public.scripts enable row level security;

create policy "scripts: owner can read" on public.scripts
  for select to authenticated using ((select auth.uid()) = user_id);
-- Created only through request_script(); written by the worker.

create table public.script_segments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  script_id uuid not null references public.scripts (id) on delete cascade,
  slide_id uuid references public.slides (id) on delete set null,
  slide_index integer not null check (slide_index >= 1),
  text text not null default '' check (char_length(text) <= 6000),
  keywords text[] not null default '{}',
  -- Estimated speaking time for this slide's script, and the time budget the user plans for it.
  est_seconds integer not null default 0 check (est_seconds between 0 and 900),
  budget_seconds integer not null default 0 check (budget_seconds between 0 and 900),
  -- Rubric criteria this slide addresses (ids from rubric_criteria; kept as data, not FKs,
  -- so editing the rubric never blocks or rewrites a script).
  criteria_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (script_id, slide_index)
);

create trigger script_segments_set_updated_at
  before update on public.script_segments
  for each row execute function public.set_updated_at();

alter table public.script_segments enable row level security;

create policy "script segments: owner can read" on public.script_segments
  for select to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Ask for a new draft. Reuses a draft that is still being generated (double clicks, retries).
-- Uses the project's style and tone, its latest ready deck, and its latest read rubric.
-- ---------------------------------------------------------------------------
create or replace function public.request_script(p_project_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_project public.projects%rowtype;
  v_deck uuid;
  v_rubric uuid;
  v_id uuid;
  v_version integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_project from public.projects where id = p_project_id and user_id = v_uid;
  if not found then
    raise exception 'project not found' using errcode = '22023';
  end if;

  -- Serialise concurrent requests for the same project.
  perform pg_advisory_xact_lock(hashtextextended(p_project_id::text, 0));

  select id into v_id from public.scripts
   where project_id = p_project_id and status = 'generating'
   limit 1;
  if v_id is not null then
    return v_id;
  end if;

  select id into v_deck from public.decks
   where project_id = p_project_id and status = 'ready'
   order by version desc limit 1;
  if v_deck is null then
    raise exception 'slides are not ready' using errcode = '22023';
  end if;

  select id into v_rubric from public.rubrics
   where project_id = p_project_id and status in ('parsed', 'confirmed')
   order by created_at desc limit 1;

  select coalesce(max(version), 0) + 1 into v_version
    from public.scripts where project_id = p_project_id;

  insert into public.scripts (user_id, project_id, deck_id, rubric_id, version, style, tone)
  values (v_uid, p_project_id, v_deck, v_rubric, v_version, v_project.script_style, v_project.tone)
  returning id into v_id;

  insert into public.jobs (user_id, kind, payload)
  values (v_uid, 'generate_script', jsonb_build_object('script_id', v_id));

  return v_id;
end;
$$;

revoke all on function public.request_script(uuid) from public, anon;
grant execute on function public.request_script(uuid) to authenticated;
