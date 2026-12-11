-- Phase 8: weekly intelligence reports and regression tracking.

-- Weekly report opt-in. Written by the update-notification-settings function, so no
-- browser column grant is needed. The report reuses the digest timezone and hour.
alter table public.projects
  add column weekly_report_enabled boolean not null default false,
  add column last_weekly_scan_at timestamptz;

create index projects_weekly_scan_idx on public.projects (last_weekly_scan_at nulls first);

-- A regression is a new report that matches an issue after it was resolved.
alter table public.issues
  add column regression_count integer not null default 0 check (regression_count >= 0),
  add column last_regression_at timestamptz;

create index issues_project_regression_idx on public.issues (project_id, last_regression_at desc)
  where last_regression_at is not null;

-- Weekly reports run hourly and send once per project and local week (Monday).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('vensaos-weekly-reports', '41 * * * *',
      $job$select private.invoke_scheduled_function('send-weekly-reports')$job$);
  end if;
end;
$$;
