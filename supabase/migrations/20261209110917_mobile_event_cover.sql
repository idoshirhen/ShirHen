alter table public.events
  add column if not exists mobile_cover_photo_id uuid
    references public.photos(id) on delete set null,
  add column if not exists mobile_cover_x integer not null default 50
    check (mobile_cover_x between 0 and 100),
  add column if not exists mobile_cover_y integer not null default 50
    check (mobile_cover_y between 0 and 100);
