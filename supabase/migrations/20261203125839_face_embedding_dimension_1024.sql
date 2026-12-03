do $$
begin
  if exists (select 1 from public.face_people) or exists (select 1 from public.photo_faces) then
    raise exception 'Face vectors already exist; refusing to reinterpret 128D data as 1024D';
  end if;
end
$$;

drop index if exists public.face_people_centroid_hnsw_idx;
alter table public.face_people
  alter column centroid type extensions.vector(1024)
  using centroid::text::extensions.vector(1024);
alter table public.photo_faces
  alter column embedding type extensions.vector(1024)
  using embedding::text::extensions.vector(1024);
create index face_people_centroid_hnsw_idx
  on public.face_people using hnsw (centroid extensions.vector_cosine_ops)
  with (m=16, ef_construction=64);

drop function if exists public.match_face_person(uuid, extensions.vector);
create function public.match_face_person(
  p_event_id uuid,
  p_embedding extensions.vector(1024)
)
returns table(person_id uuid, similarity real)
language sql
stable
set search_path = public, extensions
as $$
  select p.id, (1 - (p.centroid <=> p_embedding))::real
  from public.face_people p
  where p.event_id = p_event_id
  order by p.centroid <=> p_embedding
  limit 1
$$;
revoke all on function public.match_face_person(uuid, extensions.vector) from public, anon, authenticated;
grant execute on function public.match_face_person(uuid, extensions.vector) to service_role;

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
      where fp.event_id=p_event_id
      order by fp.centroid <=> v_embedding
      limit 1;

    if v_person_id is null or v_similarity < p_match_threshold then
      insert into public.face_people(event_id,centroid,face_count,representative_photo_id,representative_x,representative_y,representative_width,representative_height)
      values(p_event_id,v_embedding,1,p_photo_id,v_x,v_y,v_width,v_height)
      returning id into v_person_id;
      v_new_people := v_new_people + 1;
    end if;

    insert into public.photo_faces(event_id,photo_id,person_id,embedding,x,y,width,height,confidence)
    values(p_event_id,p_photo_id,v_person_id,v_embedding,v_x,v_y,v_width,v_height,v_confidence);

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