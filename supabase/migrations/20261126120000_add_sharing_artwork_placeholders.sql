alter table public.submissions
  add column if not exists sharing_placeholder boolean not null default false,
  add column if not exists calendar_event_id text,
  add column if not exists sharing_placeholder_drive_file_id text;

create unique index if not exists submissions_sharing_placeholder_event_idx
  on public.submissions (calendar_event_id)
  where sharing_placeholder and calendar_event_id is not null;

create index if not exists submissions_sharing_placeholder_show_idx
  on public.submissions (lower(producer_email), show_start_at)
  where sharing_placeholder;

comment on column public.submissions.sharing_placeholder is
  'True only for provisional calendar artwork shown in the sharing module before resident submission.';
