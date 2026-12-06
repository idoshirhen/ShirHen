-- Keep face rows intact when identities are merged. A merge is a reversible
-- alias from a source identity to an active target identity.
alter table public.face_people
  add column if not exists merged_into uuid references public.face_people(id) on delete set null;

create index if not exists face_people_active_event_idx
  on public.face_people(event_id, face_count desc, id)
  where merged_into is null;

create table if not exists public.face_identity_merge_batches (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  target_person_id uuid not null references public.face_people(id) on delete cascade,
  source_person_ids uuid[] not null,
  actor_user_id uuid,
  created_at timestamptz not null default now(),
  reverted_at timestamptz,
  check (cardinality(source_person_ids) > 0)
);

create index if not exists face_identity_merge_batches_event_idx
  on public.face_identity_merge_batches(event_id, created_at desc);

alter table public.face_identity_merge_batches enable row level security;

create or replace function public.merge_face_identities(
  p_event_id uuid,
  p_target_person_id uuid,
  p_source_person_ids uuid[]
)
returns uuid
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_batch_id uuid;
  v_user_id uuid := auth.uid();
  v_source_count integer;
begin
  if v_user_id is null or not exists (
    select 1 from public.studio_admins sa where sa.user_id=v_user_id
  ) then
    raise exception 'Studio admin access required';
  end if;
  if p_event_id is null or p_target_person_id is null
     or coalesce(cardinality(p_source_person_ids),0)=0
     or cardinality(p_source_person_ids)>50
     or p_target_person_id=any(p_source_person_ids) then
    raise exception 'Invalid merge request';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('shirhen.face-index:' || p_event_id::text, 0));

  if not exists (select 1 from public.face_people
    where id=p_target_person_id and event_id=p_event_id and merged_into is null) then
    raise exception 'Target identity must be active in this event';
  end if;

  select count(*) into v_source_count
  from public.face_people fp
  where fp.id=any(p_source_person_ids)
    and fp.event_id=p_event_id and fp.merged_into is null;
  if v_source_count<>cardinality(p_source_person_ids) then
    raise exception 'Every source identity must be active in this event';
  end if;

  insert into public.face_identity_merge_batches(event_id,target_person_id,source_person_ids,actor_user_id)
  values(p_event_id,p_target_person_id,p_source_person_ids,v_user_id)
  returning id into v_batch_id;

  update public.face_people
  set merged_into=p_target_person_id
  where id=any(p_source_person_ids) and event_id=p_event_id;

  update public.face_people target
  set centroid=(select avg(pf.embedding) from public.photo_faces pf
                join public.face_people owner on owner.id=pf.person_id
                where pf.event_id=p_event_id
                  and (pf.person_id=p_target_person_id or owner.merged_into=p_target_person_id)),
      face_count=(select count(*)::integer from public.photo_faces pf
                  join public.face_people owner on owner.id=pf.person_id
                  where pf.event_id=p_event_id
                    and (pf.person_id=p_target_person_id or owner.merged_into=p_target_person_id))
  where target.id=p_target_person_id;

  return v_batch_id;
end;
$$;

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

  update public.face_people target
  set centroid=(select avg(pf.embedding) from public.photo_faces pf where pf.person_id=target.id),
      face_count=(select count(*)::integer from public.photo_faces pf where pf.person_id=target.id)
  where target.id=v_batch.target_person_id;

  update public.face_identity_merge_batches set reverted_at=now() where id=v_batch.id;
  return true;
end;
$$;

revoke all on function public.merge_face_identities(uuid,uuid,uuid[]) from public, anon;
revoke all on function public.undo_face_identity_merge(uuid) from public, anon;
grant execute on function public.merge_face_identities(uuid,uuid,uuid[]) to authenticated;
grant execute on function public.undo_face_identity_merge(uuid) to authenticated;

create or replace function public.index_photo_faces(
  p_event_id uuid,
  p_photo_id uuid,
  p_faces jsonb,
  p_match_threshold real default 0.65
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_photo public.photos%rowtype;
  v_item jsonb;
  v_embedding extensions.vector(1024);
  v_person_id uuid;
  v_similarity real;
  v_x real;
  v_y real;
  v_width real;
  v_height real;
  v_confidence real;
  v_face_count integer := 0;
  v_new_people integer := 0;
  v_processed integer;
  v_total integer;
begin
  if jsonb_typeof(p_faces) <> 'array' or jsonb_array_length(p_faces) > 30 then
    raise exception 'Invalid face list';
  end if;
  if p_match_threshold < 0 or p_match_threshold > 1 then
    raise exception 'Invalid match threshold';
  end if;
  if not exists (select 1 from public.events where id=p_event_id and face_search_enabled) then
    raise exception 'Face search is disabled';
  end if;
  select p.* into v_photo
  from public.photos p
  join public.categories c on c.id=p.category_id
  where p.id=p_photo_id and c.event_id=p_event_id
  for update of p;
  if not found then raise exception 'Photo not found'; end if;
  if v_photo.face_scanned_at is not null then
    return jsonb_build_object('skipped',true,'faces',v_photo.face_scan_faces);
  end if;

  perform pg_advisory_xact_lock(hashtextextended('shirhen.face-index:' || p_event_id::text, 0));

  for v_item in select value from jsonb_array_elements(p_faces)
  loop
    v_embedding := (v_item->'embedding')::text::extensions.vector(1024);
    v_x := (v_item->'x')::text::real;
    v_y := (v_item->'y')::text::real;
    v_width := (v_item->'width')::text::real;
    v_height := (v_item->'height')::text::real;
    v_confidence := coalesce((v_item->'confidence')::text::real,0);
    if v_x<0 or v_y<0 or v_width<=0 or v_height<=0 or v_x+v_width>1.001 or v_y+v_height>1.001 or v_confidence<0 or v_confidence>1 then
      raise exception 'Invalid face bounds';
    end if;

    select fp.id, (1-(fp.centroid <=> v_embedding))::real
      into v_person_id, v_similarity
      from public.face_people fp
      where fp.event_id=p_event_id and fp.merged_into is null
      order by fp.centroid <=> v_embedding
      limit 1;

    if v_person_id is null or v_similarity < p_match_threshold then
      insert into public.face_people(event_id,centroid,face_count,representative_photo_id,representative_x,representative_y,representative_width,representative_height)
      values(p_event_id,v_embedding,1,p_photo_id,v_x,v_y,v_width,v_height)
      returning id into v_person_id;
      v_new_people := v_new_people + 1;
    end if;

    insert into public.photo_faces(event_id,photo_id,person_id,embedding,x,y,width,height,confidence)
    values(p_event_id,p_photo_id,v_person_id,v_embedding,v_x,v_y,v_width,v_height,v_confidence)
    on conflict (photo_id,person_id) do update
      set embedding=case when excluded.confidence>photo_faces.confidence then excluded.embedding else photo_faces.embedding end,
          x=case when excluded.confidence>photo_faces.confidence then excluded.x else photo_faces.x end,
          y=case when excluded.confidence>photo_faces.confidence then excluded.y else photo_faces.y end,
          width=case when excluded.confidence>photo_faces.confidence then excluded.width else photo_faces.width end,
          height=case when excluded.confidence>photo_faces.confidence then excluded.height else photo_faces.height end,
          confidence=greatest(photo_faces.confidence,excluded.confidence);

    if v_similarity is not null and v_similarity >= p_match_threshold then
      update public.face_people fp
      set centroid=(select avg(pf.embedding) from public.photo_faces pf where pf.person_id=v_person_id),
          face_count=(select count(*)::integer from public.photo_faces pf where pf.person_id=v_person_id)
      where fp.id=v_person_id;
    end if;
    v_face_count := v_face_count + 1;
  end loop;

  update public.photos set face_scanned_at=now(),face_scan_faces=v_face_count where id=p_photo_id;
  update public.events
    set face_index_processed=face_index_processed+1,
        face_index_faces=face_index_faces+v_face_count,
        face_index_status=case when face_index_processed+1 >= face_index_total then 'completed' else 'processing' end
    where id=p_event_id
    returning face_index_processed,face_index_total into v_processed,v_total;

  return jsonb_build_object('skipped',false,'faces',v_face_count,'new_people',v_new_people,'processed',v_processed,'total',v_total);
end;
$$;

revoke all on function public.index_photo_faces(uuid,uuid,jsonb,real) from public, anon, authenticated;
grant execute on function public.index_photo_faces(uuid,uuid,jsonb,real) to service_role;

create or replace function public.search_face_photos(
  p_event_id uuid,
  p_person_ids uuid[] default '{}',
  p_match_mode text default 'any',
  p_min_people integer default 1,
  p_max_people integer default null,
  p_offset integer default 0,
  p_limit integer default 300
)
returns table(photo_id uuid,category_id uuid,filename text,people_count integer)
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  with canonical_faces as (
    select pf.photo_id,coalesce(owner.merged_into,pf.person_id) as canonical_person_id
    from public.photo_faces pf
    join public.face_people owner on owner.id=pf.person_id and owner.event_id=p_event_id
    where pf.event_id=p_event_id
  ), selected as (
    select cf.photo_id,
      count(distinct cf.canonical_person_id)::integer as people_count,
      count(distinct cf.canonical_person_id) filter (where cf.canonical_person_id=any(coalesce(p_person_ids,'{}'::uuid[])))::integer as selected_count
    from canonical_faces cf
    group by cf.photo_id
    having count(distinct cf.canonical_person_id) >= greatest(coalesce(p_min_people,1),1)
      and (p_max_people is null or count(distinct cf.canonical_person_id) <= p_max_people)
      and (
        coalesce(cardinality(p_person_ids),0)=0
        or (p_match_mode='all' and count(distinct cf.canonical_person_id) filter (where cf.canonical_person_id=any(coalesce(p_person_ids,'{}'::uuid[])))=cardinality(p_person_ids))
        or (p_match_mode='any' and count(distinct cf.canonical_person_id) filter (where cf.canonical_person_id=any(coalesce(p_person_ids,'{}'::uuid[])))>0)
      )
  )
  select p.id,p.category_id,p.filename,selected.people_count
  from selected join public.photos p on p.id=selected.photo_id
  join public.categories c on c.id=p.category_id
  where c.event_id=p_event_id and p.drive_file_id is not null
  order by c.name,p.filename,p.id
  offset greatest(coalesce(p_offset,0),0)
  limit least(greatest(coalesce(p_limit,300),1),300)
$$;

create or replace function public.count_face_search_photos(
  p_event_id uuid,
  p_person_ids uuid[] default '{}',
  p_match_mode text default 'any',
  p_min_people integer default 1,
  p_max_people integer default null
)
returns bigint
language sql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
  with canonical_faces as (
    select pf.photo_id,coalesce(owner.merged_into,pf.person_id) as canonical_person_id
    from public.photo_faces pf
    join public.face_people owner on owner.id=pf.person_id and owner.event_id=p_event_id
    where pf.event_id=p_event_id
  ), selected as (
    select cf.photo_id
    from canonical_faces cf
    group by cf.photo_id
    having count(distinct cf.canonical_person_id)>=greatest(coalesce(p_min_people,1),1)
      and (p_max_people is null or count(distinct cf.canonical_person_id)<=p_max_people)
      and (
        coalesce(cardinality(p_person_ids),0)=0
        or (p_match_mode='all' and count(distinct cf.canonical_person_id) filter (where cf.canonical_person_id=any(coalesce(p_person_ids,'{}'::uuid[])))=cardinality(p_person_ids))
        or (p_match_mode='any' and count(distinct cf.canonical_person_id) filter (where cf.canonical_person_id=any(coalesce(p_person_ids,'{}'::uuid[])))>0)
      )
  )
  select count(*)::bigint from selected
  join public.photos p on p.id=selected.photo_id
  join public.categories c on c.id=p.category_id
  where c.event_id=p_event_id and p.drive_file_id is not null
$$;
