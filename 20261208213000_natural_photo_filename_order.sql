create or replace function public.shirhen_natural_filename_key(p_filename text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select coalesce(
    string_agg(
      case
        when token ~ '^[0-9]+$' then
          '0' || lpad(length(number_value)::text, 8, '0') || ':' || number_value
        else
          '1' || token
      end,
      '' order by ord
    ),
    ''
  )
  from regexp_matches(lower(coalesce(p_filename, '')), '([0-9]+|[^0-9]+)', 'g')
    with ordinality as matches(parts, ord)
  cross join lateral (
    select
      matches.parts[1] as token,
      coalesce(nullif(ltrim(matches.parts[1], '0'), ''), '0') as number_value
  ) as tokens;
$$;

revoke all on function public.shirhen_natural_filename_key(text) from public, anon, authenticated;
grant execute on function public.shirhen_natural_filename_key(text) to service_role;

drop index if exists public.photos_gallery_page_idx;
create index if not exists photos_gallery_page_natural_idx
  on public.photos (
    category_id,
    public.shirhen_natural_filename_key(filename),
    lower(filename),
    filename,
    id
  )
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
  order by
    c.sort_order asc,
    c.name asc,
    public.shirhen_natural_filename_key(p.filename) asc,
    lower(p.filename) asc,
    p.filename asc,
    p.id asc
  offset greatest(p_offset, 0)
  limit least(greatest(p_limit, 1), 301);
$$;

revoke all on function public.shirhen_gallery_page(uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public.shirhen_gallery_page(uuid, integer, integer)
  to service_role;