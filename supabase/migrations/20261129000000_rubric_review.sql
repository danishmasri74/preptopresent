-- Rubric review (spec F-15): the user edits criteria and confirms them; the worker checks how
-- well the slides cover each criterion.
--
-- Saving goes through save_rubric_criteria() so the whole list is replaced atomically and the
-- 100% rule is enforced on confirm. Coverage is written by the check_rubric_coverage job.

-- ---------------------------------------------------------------------------
-- Coverage columns
-- ---------------------------------------------------------------------------
alter table public.rubric_criteria
  add column coverage text check (coverage in ('covered', 'partial', 'missing', 'not_in_slides')),
  add column coverage_slides integer[] not null default '{}',
  add column coverage_note text check (char_length(coverage_note) <= 300);

comment on column public.rubric_criteria.coverage is
  'How well the current slides cover this criterion. Null = not checked yet (or the criterion changed since). not_in_slides = assessed in the talk itself, e.g. delivery.';

alter table public.rubrics
  add column coverage_status text check (coverage_status in ('pending', 'running', 'done', 'failed')),
  add column coverage_deck_id uuid references public.decks (id) on delete set null,
  add column coverage_model text,
  add column coverage_prompt_version text,
  add column confirmed_at timestamptz;

-- ---------------------------------------------------------------------------
-- Save (and optionally confirm) the edited criteria list
-- p_criteria: [{ "id": uuid|null, "name": text, "weight": number, "description": text }, ...]
-- Criteria keep their id (and coverage) unless their name or description changed; removed
-- criteria are deleted. Confirming requires weights totalling exactly 100.
-- ---------------------------------------------------------------------------
create or replace function public.save_rubric_criteria(
  p_rubric_id uuid,
  p_criteria jsonb,
  p_confirm boolean default true
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_rubric public.rubrics%rowtype;
  v_item jsonb;
  v_pos integer := 0;
  v_name text;
  v_weight numeric;
  v_desc text;
  v_id uuid;
  v_keep uuid[] := '{}';
  v_total numeric := 0;
  v_stale boolean := false;
  v_deck uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_rubric from public.rubrics
   where id = p_rubric_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'rubric not found' using errcode = '22023';
  end if;
  if v_rubric.status not in ('parsed', 'confirmed') then
    raise exception 'rubric is not ready to edit' using errcode = '22023';
  end if;

  if jsonb_typeof(p_criteria) <> 'array'
     or jsonb_array_length(p_criteria) < 1
     or jsonb_array_length(p_criteria) > 20 then
    raise exception 'between 1 and 20 criteria' using errcode = '22023';
  end if;

  -- Validate everything before changing anything.
  for v_item in select * from jsonb_array_elements(p_criteria) loop
    v_name := btrim(coalesce(v_item ->> 'name', ''));
    v_weight := (v_item ->> 'weight')::numeric;
    if char_length(v_name) not between 1 and 120 then
      raise exception 'criterion name must be 1-120 characters' using errcode = '22023';
    end if;
    if v_weight is null or v_weight < 0 or v_weight > 100 or v_weight <> round(v_weight, 2) then
      raise exception 'weight must be 0-100 with at most 2 decimals' using errcode = '22023';
    end if;
    if char_length(coalesce(v_item ->> 'description', '')) > 2000 then
      raise exception 'description too long' using errcode = '22023';
    end if;
    v_total := v_total + v_weight;
  end loop;

  if p_confirm and v_total <> 100 then
    raise exception 'weights must add up to 100 (now %)', v_total using errcode = '22023';
  end if;

  -- Move existing rows out of the way so positions can be reassigned without clashes.
  update public.rubric_criteria set position = position + 1000 where rubric_id = p_rubric_id;

  for v_item in select * from jsonb_array_elements(p_criteria) loop
    v_pos := v_pos + 1;
    v_name := btrim(v_item ->> 'name');
    v_weight := (v_item ->> 'weight')::numeric;
    v_desc := btrim(coalesce(v_item ->> 'description', ''));
    v_id := nullif(v_item ->> 'id', '')::uuid;

    if v_id is not null and exists (
      select 1 from public.rubric_criteria where id = v_id and rubric_id = p_rubric_id
    ) then
      update public.rubric_criteria c
         set position = v_pos,
             weight = v_weight,
             name = v_name,
             description = v_desc,
             -- Coverage is about the wording: clear it when the wording changes.
             coverage = case when c.name = v_name and c.description = v_desc then c.coverage end,
             coverage_slides = case when c.name = v_name and c.description = v_desc
                                    then c.coverage_slides else '{}' end,
             coverage_note = case when c.name = v_name and c.description = v_desc
                                  then c.coverage_note end
       where c.id = v_id;
      if not found then
        raise exception 'criterion not found' using errcode = '22023';
      end if;
      if (select coverage from public.rubric_criteria where id = v_id) is null then
        v_stale := true;
      end if;
    else
      insert into public.rubric_criteria (user_id, rubric_id, position, name, weight, description)
      values (v_uid, p_rubric_id, v_pos, v_name, v_weight, v_desc)
      returning id into v_id;
      v_stale := true;
    end if;
    v_keep := v_keep || v_id;
  end loop;

  delete from public.rubric_criteria
   where rubric_id = p_rubric_id and not (id = any (v_keep));

  update public.rubrics
     set status = case when p_confirm then 'confirmed' else status end,
         confirmed_at = case when p_confirm then now() else confirmed_at end
   where id = p_rubric_id;

  -- Re-check coverage for new or reworded criteria, if the project has slides.
  if v_stale then
    select d.id into v_deck from public.decks d
     where d.project_id = v_rubric.project_id and d.status = 'ready'
     order by d.version desc limit 1;
    if v_deck is not null then
      update public.rubrics set coverage_status = 'pending' where id = p_rubric_id;
      insert into public.jobs (user_id, kind, payload)
      values (v_uid, 'check_rubric_coverage', jsonb_build_object('rubric_id', p_rubric_id));
    end if;
  end if;

  return case when p_confirm then 'confirmed' else v_rubric.status end;
end;
$$;

revoke all on function public.save_rubric_criteria(uuid, jsonb, boolean) from public, anon;
grant execute on function public.save_rubric_criteria(uuid, jsonb, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Job queue: users may also ask for a coverage re-check of their own rubric
-- ---------------------------------------------------------------------------
create or replace function public.enqueue_job(p_kind text, p_payload jsonb default '{}'::jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if pg_column_size(p_payload) > 16384 then
    raise exception 'payload too large' using errcode = '22023';
  end if;

  if p_kind = 'ping' then
    null;
  elsif p_kind = 'ingest_deck' then
    if not exists (
      select 1 from public.decks d
      where d.id = (p_payload ->> 'deck_id')::uuid and d.user_id = v_uid
    ) then
      raise exception 'deck not found' using errcode = '22023';
    end if;
    p_payload := jsonb_build_object('deck_id', p_payload ->> 'deck_id');
  elsif p_kind in ('parse_rubric', 'check_rubric_coverage') then
    if not exists (
      select 1 from public.rubrics r
      where r.id = (p_payload ->> 'rubric_id')::uuid and r.user_id = v_uid
    ) then
      raise exception 'rubric not found' using errcode = '22023';
    end if;
    p_payload := jsonb_build_object('rubric_id', p_payload ->> 'rubric_id');
  else
    raise exception 'job kind % not allowed', p_kind using errcode = '22023';
  end if;

  insert into public.jobs (user_id, kind, payload)
  values (v_uid, p_kind, p_payload)
  returning id into v_id;
  return v_id;
end;
$$;
