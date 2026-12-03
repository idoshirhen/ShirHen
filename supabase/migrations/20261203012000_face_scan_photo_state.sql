alter table public.photos
  add column if not exists face_scanned_at timestamptz,
  add column if not exists face_scan_faces integer not null default 0 check (face_scan_faces >= 0);

create index if not exists photos_face_scan_pending_idx
  on public.photos(category_id, id)
  where face_scanned_at is null;