-- Prep workspace (spec F-17): the user edits each slide's script and time budget, and asks for
-- AI edits (regenerate, shorten, make conversational, cover a rubric criterion).
--
-- Users change segments only through these functions, which check ownership, validate input
-- and keep the time estimate consistent with the text.

alter table public.script_segments
  add column edit_status text check (edit_status in ('pending', 'failed')),
  add column edit_instruction text
    check (edit_instruction in ('regenerate', 'shorten', 'conversational', 'cover_criterion')),
  add column edit_error text,
  add column edited_by_user boolean not null default false;

-- Estimated speaking time after the user edits a segment: full scripts by word count at
-- 140 wpm; key points keep the expansion ratio of the previous estimate (they are spoken at
-- more length than written), never below the time to read them.
create or replace function private_segment_seconds(
  p_style text, p_text text, p_old_text text, p_old_est integer
)
returns integer
language sql
immutable
set search_path = ''
as $$
  with w as (
    select
      coalesce(array_length(regexp_split_to_array(nullif(btrim(p_text), ''), '\s+'), 1), 0) as new_words,
      coalesce(array_length(regexp_split_to_array(nullif(btrim(p_old_text), ''), '\s+'), 1), 0) as old_words
  )
  select least(900, case
    when p_style = 'full' or old_words = 0 then ceil(new_words * 60.0 / 140)::integer
    else greatest(ceil(new_words * 60.0 / 140), round(p_old_est * new_words::numeric / old_words))::integer
  end)
  from w;
$$;

-- Keep the helper out of the public API.
alter function private_segment_seconds(text, text, text, integer) set schema public;
revoke all on function public.private_segment_seconds(text, text, text, integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Save the user's own edits: text and/or time budget. Returns the new estimate.
-- ---------------------------------------------------------------------------
create or replace function public.update_script_segment(
  p_segment_id uuid,
  p_text text default null,
  p_budget_seconds integer default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_seg public.script_segments%rowtype;
  v_style text;
  v_est integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_seg from public.script_segments
   where id = p_segment_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'segment not found' using errcode = '22023';
  end if;
  if v_seg.edit_status = 'pending' then
    raise exception 'segment is being rewritten' using errcode = '55000';
  end if;
  if p_text is not null and char_length(p_text) > 6000 then
    raise exception 'script too long' using errcode = '22023';
  end if;
  if p_budget_seconds is not null
     and (p_budget_seconds < 0 or p_budget_seconds > 900 or p_budget_seconds % 5 <> 0) then
    raise exception 'budget must be 0-900 seconds in steps of 5' using errcode = '22023';
  end if;

  select style into v_style from public.scripts where id = v_seg.script_id;
  v_est := case
    when p_text is null or p_text = v_seg.text then v_seg.est_seconds
    else public.private_segment_seconds(v_style, p_text, v_seg.text, v_seg.est_seconds)
  end;

  update public.script_segments
     set text = coalesce(p_text, text),
         est_seconds = v_est,
         budget_seconds = coalesce(p_budget_seconds, budget_seconds),
         edited_by_user = edited_by_user or (p_text is not null and p_text <> v_seg.text),
         edit_status = case when edit_status = 'failed' then null else edit_status end,
         edit_error = null
   where id = p_segment_id;

  return v_est;
end;
$$;

revoke all on function public.update_script_segment(uuid, text, integer) from public, anon;
grant execute on function public.update_script_segment(uuid, text, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Ask the AI to rewrite one segment. cover_criterion needs a criterion the user owns.
-- ---------------------------------------------------------------------------
create or replace function public.request_segment_edit(
  p_segment_id uuid,
  p_instruction text,
  p_criterion_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_seg public.script_segments%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_instruction not in ('regenerate', 'shorten', 'conversational', 'cover_criterion') then
    raise exception 'unknown instruction' using errcode = '22023';
  end if;
  if p_instruction = 'cover_criterion' and not exists (
    select 1 from public.rubric_criteria where id = p_criterion_id and user_id = v_uid
  ) then
    raise exception 'criterion not found' using errcode = '22023';
  end if;

  select * into v_seg from public.script_segments
   where id = p_segment_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'segment not found' using errcode = '22023';
  end if;
  if v_seg.edit_status = 'pending' then
    return;  -- already being rewritten (double click)
  end if;

  update public.script_segments
     set edit_status = 'pending', edit_instruction = p_instruction, edit_error = null
   where id = p_segment_id;

  insert into public.jobs (user_id, kind, payload)
  values (
    v_uid,
    'edit_script_segment',
    jsonb_strip_nulls(jsonb_build_object(
      'segment_id', p_segment_id,
      'instruction', p_instruction,
      'criterion_id', case when p_instruction = 'cover_criterion' then p_criterion_id end
    ))
  );
end;
$$;

revoke all on function public.request_segment_edit(uuid, text, uuid) from public, anon;
grant execute on function public.request_segment_edit(uuid, text, uuid) to authenticated;
