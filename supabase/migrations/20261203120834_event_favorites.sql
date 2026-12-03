create table public.event_favorites (
  event_id uuid not null references public.events(id) on delete cascade,
  photo_id uuid not null references public.photos(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (event_id, photo_id)
);

alter table public.event_favorites enable row level security;
revoke all on public.event_favorites from anon, authenticated;
grant select, insert, delete on public.event_favorites to service_role;

create index event_favorites_event_created_idx
  on public.event_favorites (event_id, created_at desc);
