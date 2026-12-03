create or replace function public.count_face_search_photos(
  p_event_id uuid,
  p_person_ids uuid[] default '{}'::uuid[],
  p_match_mode text default 'any',
  p_min_people integer default 1,
  p_max_people integer default null
)
returns bigint
language sql
stable
security definer
set search_path=public,extensions,pg_temp
as $$
  with selected as (
    select pf.photo_id,
      count(distinct pf.person_id)::integer as people_count,
      count(distinct pf.person_id) filter (
        where pf.person_id = any(coalesce(p_person_ids,'{}'::uuid[]))
      )::integer as selected_count
    from public.photo_faces pf
    where pf.event_id=p_event_id
    group by pf.photo_id
    having count(distinct pf.person_id) >= greatest(coalesce(p_min_people,1),1)
      and (p_max_people is null or count(distinct pf.person_id) <= p_max_people)
      and (
        coalesce(cardinality(p_person_ids),0)=0
        or (p_match_mode='all' and count(distinct pf.person_id) filter (
          where pf.person_id = any(coalesce(p_person_ids,'{}'::uuid[]))
        ) = cardinality(p_person_ids))
        or (p_match_mode='any' and count(distinct pf.person_id) filter (
          where pf.person_id = any(coalesce(p_person_ids,'{}'::uuid[]))
        ) > 0)
      )
  )
  select count(*)::bigint
  from selected
  join public.photos p on p.id=selected.photo_id
  join public.categories c on c.id=p.category_id
  where c.event_id=p_event_id and p.drive_file_id is not null;
$$;

revoke all on function public.count_face_search_photos(uuid,uuid[],text,integer,integer)
  from public,anon,authenticated;
grant execute on function public.count_face_search_photos(uuid,uuid[],text,integer,integer)
  to service_role;
