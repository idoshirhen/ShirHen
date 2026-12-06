create or replace function public.list_face_identity_candidates(
  p_event_id uuid,
  p_min_similarity real default 0.78,
  p_limit integer default 50
)
returns table(
  target_person_id uuid,
  source_person_id uuid,
  similarity real,
  target_face_count integer,
  source_face_count integer,
  target_photo_id uuid,
  target_x real,
  target_y real,
  target_width real,
  target_height real,
  source_photo_id uuid,
  source_x real,
  source_y real,
  source_width real,
  source_height real,
  shared_separate_photos integer
)
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null or not exists (
    select 1 from public.studio_admins sa where sa.user_id=v_user_id
  ) then
    raise exception 'Studio admin access required';
  end if;
  if p_event_id is null or p_min_similarity < 0.70 or p_min_similarity > 0.99 then
    raise exception 'Invalid candidate query';
  end if;

  return query
  with candidate_pairs as (
    select
      a.id as target_id,b.id as source_id,
      (1-(a.centroid <=> b.centroid))::real as score,
      a.face_count as target_count,b.face_count as source_count,
      a.representative_photo_id as target_photo,
      a.representative_x as target_left,a.representative_y as target_top,
      a.representative_width as target_w,a.representative_height as target_h,
      b.representative_photo_id as source_photo,
      b.representative_x as source_left,b.representative_y as source_top,
      b.representative_width as source_w,b.representative_height as source_h
    from public.face_people a
    join public.face_people b on b.event_id=a.event_id and a.id<>b.id
    where a.event_id=p_event_id
      and a.merged_into is null and b.merged_into is null
      and (a.face_count>b.face_count or (a.face_count=b.face_count and a.id<b.id))
      and (1-(a.centroid <=> b.centroid)) >= p_min_similarity
      and not exists (
        select 1 from public.face_identity_merge_batches mb
        where mb.event_id=p_event_id and mb.reverted_at is null
          and mb.target_person_id=a.id and b.id=any(mb.source_person_ids)
      )
  )
  select cp.target_id,cp.source_id,cp.score,cp.target_count,cp.source_count,
    cp.target_photo,cp.target_left,cp.target_top,cp.target_w,cp.target_h,
    cp.source_photo,cp.source_left,cp.source_top,cp.source_w,cp.source_h,
    coalesce((
      select count(*)::integer
      from public.photo_faces tf
      join public.photo_faces sf on sf.photo_id=tf.photo_id and sf.person_id=cp.source_id
      where tf.person_id=cp.target_id
        and (
          greatest(0,least(tf.x+tf.width,sf.x+sf.width)-greatest(tf.x,sf.x))
          * greatest(0,least(tf.y+tf.height,sf.y+sf.height)-greatest(tf.y,sf.y))
        ) / nullif(tf.width*tf.height+sf.width*sf.height-
          greatest(0,least(tf.x+tf.width,sf.x+sf.width)-greatest(tf.x,sf.x))
          * greatest(0,least(tf.y+tf.height,sf.y+sf.height)-greatest(tf.y,sf.y)),0) < 0.1
    ),0)
  from candidate_pairs cp
  order by cp.score desc,cp.source_count desc
  limit least(greatest(coalesce(p_limit,50),1),100);
end;
$$;

revoke all on function public.list_face_identity_candidates(uuid,real,integer) from public, anon;
grant execute on function public.list_face_identity_candidates(uuid,real,integer) to authenticated;
