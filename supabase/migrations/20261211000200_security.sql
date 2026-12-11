-- VensaOS access control.
--
-- anon:          no table access at all. Public flows (feedback form, tracking page)
--                go through Edge Functions that validate input and token hashes.
-- authenticated: may create projects and edit a safe subset of project columns;
--                may read rows they own; every other write goes through Edge Functions.
-- Edge Functions connect as the database owner and re-check authorization in code.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated, public;
revoke all on all sequences in schema public from anon, authenticated;

alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated, public;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

alter table public.projects enable row level security;
alter table public.feedback_submissions enable row level security;
alter table public.issues enable row level security;
alter table public.issue_reports enable row level security;
alter table public.duplicate_suggestions enable row level security;
alter table public.activity_events enable row level security;
alter table public.reporter_access enable row level security;
alter table public.reporter_messages enable row level security;
alter table public.feedback_attachments enable row level security;
alter table public.notification_deliveries enable row level security;

-- ---------------------------------------------------------------------------
-- Projects: owner-managed, limited columns
-- ---------------------------------------------------------------------------

grant select on public.projects to authenticated;
grant insert (name, slug, product_url, description) on public.projects to authenticated;
grant update (name, product_url, description, allow_anonymous, feedback_types_enabled,
  collect_reporter_email, is_active) on public.projects to authenticated;

create policy projects_owner_select on public.projects
  for select to authenticated using (owner_id = (select auth.uid()));
create policy projects_owner_insert on public.projects
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy projects_owner_update on public.projects
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Owner-readable, function-written tables
-- ---------------------------------------------------------------------------

grant select on public.feedback_submissions, public.issues, public.issue_reports,
  public.duplicate_suggestions, public.activity_events, public.reporter_messages,
  public.notification_deliveries to authenticated;

create policy feedback_submissions_owner_select on public.feedback_submissions
  for select to authenticated using (owner_id = (select auth.uid()));
create policy issues_owner_select on public.issues
  for select to authenticated using (owner_id = (select auth.uid()));
create policy issue_reports_owner_select on public.issue_reports
  for select to authenticated using (owner_id = (select auth.uid()));
create policy duplicate_suggestions_owner_select on public.duplicate_suggestions
  for select to authenticated using (owner_id = (select auth.uid()));
create policy activity_events_owner_select on public.activity_events
  for select to authenticated using (owner_id = (select auth.uid()));
create policy reporter_messages_owner_select on public.reporter_messages
  for select to authenticated using (owner_id = (select auth.uid()));
create policy notification_deliveries_owner_select on public.notification_deliveries
  for select to authenticated using (owner_id = (select auth.uid()));

-- Attachments: every column except the private storage path.
grant select (id, project_id, owner_id, submission_id, submission_key, attachment_key, file_name,
  mime_type, size_bytes, width, height, source, reporter_message_id, attachment_purpose,
  upload_status, created_at, updated_at) on public.feedback_attachments to authenticated;

create policy feedback_attachments_owner_select on public.feedback_attachments
  for select to authenticated using (owner_id = (select auth.uid()));

-- reporter_access: RLS enabled with no policies and no grants. Functions only.

-- ---------------------------------------------------------------------------
-- Private storage bucket for screenshots (no browser policies: functions only)
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('feedback-attachments', 'feedback-attachments', false, 10485760,
  array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- ---------------------------------------------------------------------------
-- Realtime: owners receive changes to rows RLS lets them read
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.feedback_submissions, public.issues,
      public.issue_reports, public.duplicate_suggestions, public.reporter_messages, public.activity_events;
  end if;
end;
$$;
