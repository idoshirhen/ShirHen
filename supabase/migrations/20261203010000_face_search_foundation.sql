create extension if not exists vector with schema extensions;

alter table public.events
  add column if not exists face_search_enabled boolean not null default false,
  add column if not exists face_index_status text not null default 'not_started'
    check (face_index_status in ('not_started','queued','processing','completed','partial','failed')),
  add column if not exists face_index_total integer not null default 0 check (face_index_total >= 0),
  add column if not exists face_index_processed integer not null default 0 check (face_index_processed >= 0),
  add column if not exists face_index_faces integer not null default 0 check (face_index_faces >= 0);

create table if not exists public.face_people (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  centroid extensions.vector(128) not null,
  face_count integer not null default 1 check (face_count > 0),
  representative_photo_id uuid references public.photos(id) on delete set null,
  representative_x real not null default 0 check (representative_x between 0 and 1),
  representative_y real not null default 0 check (representative_y between 0 and 1),
  representative_width real not null default 0 check (representative_width between 0 and 1),
  representative_height real not null default 0 check (representative_height between 0 and 1),
  created_at timestamptz not null default now()
);

create table if not exists public.photo_faces (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  photo_id uuid not null references public.photos(id) on delete cascade,
  person_id uuid not null references public.face_people(id) on delete cascade,
  embedding extensions.vector(128) not null,
  x real not null check (x between 0 and 1),
  y real not null check (y between 0 and 1),
  width real not null check (width between 0 and 1),
  height real not null check (height between 0 and 1),
  confidence real not null default 0 check (confidence between 0 and 1),
  created_at timestamptz not null default now(),
  unique(photo_id,person_id)
);

create index if not exists face_people_event_idx on public.face_people(event_id);
create index if not exists face_people_centroid_hnsw_idx on public.face_people using hnsw (centroid extensions.vector_cosine_ops) with (m=16, ef_construction=64);
create index if not exists photo_faces_event_photo_idx on public.photo_faces(event_id,photo_id);
create index if not exists photo_faces_event_person_idx on public.photo_faces(event_id,person_id);

alter table public.face_people enable row level security;
alter table public.photo_faces enable row level security;

drop policy if exists studio_access on public.face_people;
create policy studio_access on public.face_people for all to authenticated
  using (exists (select 1 from public.studio_admins where studio_admins.user_id = (select auth.uid())))
  with check (exists (select 1 from public.studio_admins where studio_admins.user_id = (select auth.uid())));

drop policy if exists studio_access on public.photo_faces;
create policy studio_access on public.photo_faces for all to authenticated
  using (exists (select 1 from public.studio_admins where studio_admins.user_id = (select auth.uid())))
  with check (exists (select 1 from public.studio_admins where studio_admins.user_id = (select auth.uid())));

create or replace function public.match_face_person(p_event_id uuid, p_embedding extensions.vector(128))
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
