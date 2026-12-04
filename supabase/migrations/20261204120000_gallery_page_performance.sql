create index if not exists photos_gallery_page_idx
  on public.photos (category_id, filename, id)
  where drive_file_id is not null;

create or replace function public.shirhen_gallery_page(
  p_event_id uuid,
  p_offset integer,
  p_limit integer
)
returns table (
  id uuid,
  category_id uuid,
  filename text
)
language sql
stable
set search_path = ''
as $$
  select p.id, p.category_id, p.filename
  from public.categories as c
  join public.photos as p on p.category_id = c.id
  where c.event_id = p_event_id
    and p.drive_file_id is not null
  order by c.sort_order asc, c.name asc, p.filename asc, p.id asc
  offset greatest(p_offset, 0)
  limit least(greatest(p_limit, 1), 301);
$$;

revoke all on function public.shirhen_gallery_page(uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public.shirhen_gallery_page(uuid, integer, integer)
  to service_role;
