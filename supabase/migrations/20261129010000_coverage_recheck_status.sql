-- When a user asks for a coverage re-check, mark the rubric as pending straight away so the
-- review screen shows progress (users can't update rubrics rows themselves).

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
    if p_kind = 'check_rubric_coverage' then
      update public.rubrics set coverage_status = 'pending'
       where id = (p_payload ->> 'rubric_id')::uuid;
    end if;
  else
    raise exception 'job kind % not allowed', p_kind using errcode = '22023';
  end if;

  insert into public.jobs (user_id, kind, payload)
  values (v_uid, p_kind, p_payload)
  returning id into v_id;
  return v_id;
end;
$$;
