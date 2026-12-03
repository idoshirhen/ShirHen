create or replace function public.mark_face_index_dirty_for_new_photos()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.events e
  set face_index_status='partial'
  where e.face_search_enabled
    and e.id in (
      select distinct c.event_id
      from new_rows n
      join public.categories c on c.id=n.category_id
    );
  return null;
end;
$$;

drop trigger if exists photos_face_index_dirty on public.photos;
create trigger photos_face_index_dirty
after insert on public.photos
referencing new table as new_rows
for each statement
execute function public.mark_face_index_dirty_for_new_photos();

revoke all on function public.mark_face_index_dirty_for_new_photos() from public, anon, authenticated;
grant execute on function public.mark_face_index_dirty_for_new_photos() to service_role;
