alter table public.submissions
  add column if not exists centova_status text
    check (centova_status in ('success', 'failed')),
  add column if not exists centova_message text;
