create or replace function public.undo_face_identity_merge(p_batch_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_batch public.face_identity_merge_batches%rowtype;
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null or not exists (
    select 1 from public.studio_admins sa where sa.user_id=v_user_id
  ) then
    raise exception 'Studio admin access required';
  end if;

  select * into v_batch from public.face_identity_merge_batches
  where id=p_batch_id and reverted_at is null for update;
  if not found then raise exception 'Active merge batch not found'; end if;

  perform pg_advisory_xact_lock(hashtextextended('shirhen.face-index:' || v_batch.event_id::text, 0));

  update public.face_people
  set merged_into=null
  where id=any(v_batch.source_person_ids)
    and event_id=v_batch.event_id and merged_into=v_batch.target_person_id;

  -- Keep identities from other active merge batches in the target centroid.
  update public.face_people target
  set centroid=(select avg(pf.embedding) from public.photo_faces pf
                join public.face_people owner on owner.id=pf.person_id
                where pf.event_id=v_batch.event_id
                  and (pf.person_id=v_batch.target_person_id or owner.merged_into=v_batch.target_person_id)),
      face_count=(select count(*)::integer from public.photo_faces pf
                  join public.face_people owner on owner.id=pf.person_id
                  where pf.event_id=v_batch.event_id
                    and (pf.person_id=v_batch.target_person_id or owner.merged_into=v_batch.target_person_id))
  where target.id=v_batch.target_person_id;

  update public.face_identity_merge_batches set reverted_at=now() where id=v_batch.id;
  return true;
end;
$$;

revoke all on function public.undo_face_identity_merge(uuid) from public,anon;
grant execute on function public.undo_face_identity_merge(uuid) to authenticated;
