-- Rehearsal recordings (spec F-31; architecture §4, §5.2).
--
-- The browser records two streams: audio-only Opus for analysis and, unless the session is
-- audio-only or the student turned video off, a WebM video for replay. Both are written to
-- IndexedDB first and deleted locally only once the server confirms them, so a dropped connection
-- or a closed tab loses nothing.
--   audio → private `recordings` bucket, "<user_id>/<session_id>/audio.webm"
--   video → Cloudflare R2, "<user_id>/<session_id>.webm", as an S3 multipart upload whose parts
--           the Next.js server signs one at a time after checking ownership here (R2 has no RLS).
-- Talks under a minute (too_short) are never scored, so their media is discarded.

create table public.session_media (
  session_id uuid primary key references public.sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  audio_path text not null,
  audio_bytes bigint check (audio_bytes >= 0),
  audio_status text not null default 'uploading'
    check (audio_status in ('uploading', 'ready', 'deleted')),
  -- Null when the session has no video (audio-only, or video turned off).
  video_key text,
  video_upload_id text,
  video_bytes bigint check (video_bytes >= 0),
  video_status text check (video_status in ('uploading', 'ready', 'deleted')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((video_key is null) = (video_status is null))
);

create index session_media_user_idx on public.session_media (user_id);

create trigger session_media_set_updated_at
  before update on public.session_media
  for each row execute function public.set_updated_at();

alter table public.session_media enable row level security;

create policy "session media: owner can read" on public.session_media
  for select to authenticated using ((select auth.uid()) = user_id);
-- Written only through the functions below and by the worker.

-- Every new rehearsal gets its media row, with paths fixed by the server (never the browser).
create or replace function public.create_session_media()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_video boolean := not new.audio_only and coalesce((new.settings->>'save_video')::boolean, false);
begin
  insert into public.session_media (session_id, user_id, audio_path, video_key, video_status)
  values (
    new.id,
    new.user_id,
    new.user_id::text || '/' || new.id::text || '/audio.webm',
    case when v_video then new.user_id::text || '/' || new.id::text || '.webm' end,
    case when v_video then 'uploading' end
  );
  return new;
end;
$$;

revoke all on function public.create_session_media() from public, anon, authenticated;

create trigger sessions_create_media
  after insert on public.sessions
  for each row execute function public.create_session_media();

-- ---------------------------------------------------------------------------
-- Storage: private `recordings` bucket (audio only; videos live in R2).
-- 32 kbps Opus for 15 minutes is about 4 MB; the limit leaves room for higher browser bitrates.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('recordings', 'recordings', false, 52428800, array['audio/webm', 'audio/ogg'])
on conflict (id) do nothing;

create policy "recordings bucket: owner can upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Re-uploading after an interrupted attempt overwrites the same path (upsert needs update).
create policy "recordings bucket: owner can update" on storage.objects
  for update to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "recordings bucket: owner can read" on storage.objects
  for select to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "recordings bucket: owner can delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- ---------------------------------------------------------------------------
-- Audio uploaded: confirmed against the stored object itself, so the browser can't claim a file
-- it never sent. Safe to call again.
-- ---------------------------------------------------------------------------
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
  if v_media.audio_status <> 'uploading' then
    return v_media.audio_status;
  end if;
  select status into v_status from public.sessions where id = p_session_id;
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
  return 'ready';
end;
$$;

revoke all on function public.confirm_session_audio(uuid) from public, anon;
grant execute on function public.confirm_session_audio(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Video multipart upload bookkeeping, called by the Next.js server under the user's session
-- after it has talked to R2. Only the owner's own row can change.
-- ---------------------------------------------------------------------------

-- Records the R2 multipart upload id once. If two tabs race, the first id wins and is returned;
-- the server aborts the losing upload.
create or replace function public.set_video_upload(p_session_id uuid, p_upload_id text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_media public.session_media%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_upload_id is null or length(p_upload_id) not between 1 and 1024 then
    raise exception 'invalid upload id' using errcode = '22023';
  end if;
  select m.* into v_media from public.session_media m
   where m.session_id = p_session_id and m.user_id = v_uid
   for update;
  if not found or v_media.video_status is distinct from 'uploading' then
    raise exception 'no video upload for this session' using errcode = '22023';
  end if;
  if v_media.video_upload_id is not null then
    return v_media.video_upload_id;
  end if;
  update public.session_media set video_upload_id = p_upload_id where session_id = p_session_id;
  return p_upload_id;
end;
$$;

revoke all on function public.set_video_upload(uuid, text) from public, anon;
grant execute on function public.set_video_upload(uuid, text) to authenticated;

-- Marks the video ready once the server has completed the multipart upload in R2.
-- (An owner calling this directly could only mislabel their own video.)
create or replace function public.mark_video_ready(p_session_id uuid, p_bytes bigint)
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
  if p_bytes is null or p_bytes <= 0 then
    raise exception 'invalid size' using errcode = '22023';
  end if;
  update public.session_media
     set video_status = 'ready', video_bytes = p_bytes, video_upload_id = null
   where session_id = p_session_id and user_id = v_uid and video_status = 'uploading';
end;
$$;

revoke all on function public.mark_video_ready(uuid, bigint) from public, anon;
grant execute on function public.mark_video_ready(uuid, bigint) to authenticated;

-- Talks under a minute: nothing is kept. The server aborts any R2 upload first.
create or replace function public.discard_session_media(p_session_id uuid)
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
  if not exists (
    select 1 from public.sessions
     where id = p_session_id and user_id = v_uid and status = 'too_short'
  ) then
    raise exception 'only short rehearsals can be discarded' using errcode = '22023';
  end if;
  update public.session_media
     set audio_status = 'deleted',
         video_status = case when video_status is null then null else 'deleted' end,
         video_upload_id = null
   where session_id = p_session_id and user_id = v_uid;
end;
$$;

revoke all on function public.discard_session_media(uuid) from public, anon;
grant execute on function public.discard_session_media(uuid) to authenticated;
