-- VensaOS core schema.
--
-- Ownership model: every row carries the owning project's `owner_id` (auth.users.id).
-- A BEFORE INSERT/UPDATE trigger copies it from the project so it can never drift,
-- and row-level security compares it with auth.uid().
--
-- Write model: browsers may create/edit their own projects (limited columns) and read
-- their own rows. Every other write happens in Edge Functions, which connect with the
-- database owner role, run authorization checks in code, and use transactions.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.inherit_project_owner()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  project_owner uuid;
begin
  select p.owner_id into project_owner from public.projects p where p.id = new.project_id;
  if project_owner is null then
    raise exception 'Project % does not exist', new.project_id using errcode = '23503';
  end if;
  new.owner_id := project_owner;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------------

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,64}$'),
  product_url text check (product_url is null or char_length(product_url) <= 2000),
  description text check (description is null or char_length(description) <= 500),
  allow_anonymous boolean not null default true,
  feedback_types_enabled text[] not null default array['bug', 'feature', 'general']
    check (cardinality(feedback_types_enabled) between 1 and 3
      and feedback_types_enabled <@ array['bug', 'feature', 'general']),
  collect_reporter_email boolean not null default true,
  is_active boolean not null default true,
  notification_delivery_enabled boolean not null default false,
  critical_alerts_enabled boolean not null default true,
  owner_reply_alerts_enabled boolean not null default true,
  reporter_status_emails_enabled boolean not null default true,
  daily_digest_enabled boolean not null default false,
  daily_digest_include_empty boolean not null default false,
  digest_timezone text not null default 'UTC' check (char_length(digest_timezone) between 1 and 120),
  digest_hour_local integer not null default 9 check (digest_hour_local between 0 and 23),
  last_digest_scan_at timestamptz,
  maintenance_lease_holder text,
  maintenance_lease_expires_at timestamptz,
  maintenance_last_attempt_at timestamptz,
  maintenance_last_success_at timestamptz,
  maintenance_last_summary jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index projects_owner_idx on public.projects (owner_id, created_at desc);
create index projects_digest_scan_idx on public.projects (last_digest_scan_at nulls first);

create trigger projects_touch before update on public.projects
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Feedback submissions (original reporter text is never overwritten)
-- ---------------------------------------------------------------------------

create table public.feedback_submissions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  submission_key text not null check (char_length(submission_key) between 1 and 100),
  type text not null check (type in ('bug', 'feature', 'general')),
  description text not null check (char_length(description) between 1 and 5000),
  expected_behavior text check (expected_behavior is null or char_length(expected_behavior) <= 5000),
  reproduction_steps text check (reproduction_steps is null or char_length(reproduction_steps) <= 5000),
  page_url text check (page_url is null or char_length(page_url) <= 2000),
  reporter_email text check (reporter_email is null or char_length(reporter_email) <= 320),
  reporter_email_hash text,
  reporter_email_updates_enabled boolean not null default false,
  reporter_email_consent_at timestamptz,
  browser_name text,
  browser_version text,
  operating_system text,
  device_type text,
  screen_width integer check (screen_width is null or screen_width >= 0),
  screen_height integer check (screen_height is null or screen_height >= 0),
  viewport_width integer check (viewport_width is null or viewport_width >= 0),
  viewport_height integer check (viewport_height is null or viewport_height >= 0),
  context_included boolean not null default false,
  processing_status text not null default 'pending'
    check (processing_status in ('pending', 'processing', 'completed', 'failed')),
  processing_error text,
  processing_attempts integer not null default 0 check (processing_attempts >= 0),
  processing_started_at timestamptz,
  processing_completed_at timestamptz,
  processing_version text,
  ai_summary text,
  ai_category text check (ai_category is null or ai_category in
    ('ui_ux', 'functionality', 'performance', 'authentication', 'data', 'content', 'other')),
  ai_product_area text,
  ai_severity text check (ai_severity is null or ai_severity in ('critical', 'high', 'medium', 'low')),
  ai_severity_reasons text[],
  ai_keywords text[] check (ai_keywords is null or cardinality(ai_keywords) <= 8),
  ai_reproducibility text check (ai_reproducibility is null or ai_reproducibility in ('confirmed', 'likely', 'unknown')),
  ai_core_workflow_blocked boolean,
  ai_confidence double precision check (ai_confidence is null or ai_confidence between 0 and 1),
  ai_analysis_mode text check (ai_analysis_mode is null or ai_analysis_mode in ('ai', 'deterministic_fallback', 'owner_corrected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, submission_key)
);

create index feedback_submissions_project_idx on public.feedback_submissions (project_id, created_at desc);
create index feedback_submissions_owner_idx on public.feedback_submissions (owner_id, created_at desc);
create index feedback_submissions_processing_idx on public.feedback_submissions (processing_status)
  where processing_status in ('pending', 'processing', 'failed');

create trigger feedback_submissions_owner before insert or update of project_id on public.feedback_submissions
  for each row execute function public.inherit_project_owner();
create trigger feedback_submissions_touch before update on public.feedback_submissions
  for each row execute function public.touch_updated_at();

-- Reporter text is evidence: it may never change after submission.
create or replace function public.protect_original_report()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.description is distinct from old.description
     or new.expected_behavior is distinct from old.expected_behavior
     or new.reproduction_steps is distinct from old.reproduction_steps
     or new.submission_key is distinct from old.submission_key
     or new.project_id is distinct from old.project_id then
    raise exception 'Original report content is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger feedback_submissions_immutable before update on public.feedback_submissions
  for each row execute function public.protect_original_report();

-- ---------------------------------------------------------------------------
-- Issues
-- ---------------------------------------------------------------------------

create table public.issues (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  public_code text not null check (public_code ~ '^FI-[0-9A-Z]{6}$'),
  title text not null check (char_length(title) between 1 and 300),
  description text,
  category text check (category is null or category in
    ('ui_ux', 'functionality', 'performance', 'authentication', 'data', 'content', 'other')),
  product_area text,
  severity text not null default 'medium' check (severity in ('critical', 'high', 'medium', 'low')),
  priority_score double precision not null default 0,
  priority_explanation text[] not null default '{}',
  reproducibility text check (reproducibility is null or reproducibility in ('confirmed', 'likely', 'unknown')),
  core_workflow_blocked boolean not null default false,
  was_reopened boolean not null default false,
  status_reason text,
  assignee_id text,
  status text not null default 'open' check (status in (
    'unreviewed', 'needs_info', 'open', 'planned', 'in_progress', 'testing',
    'resolved', 'reopened', 'duplicate', 'dismissed')),
  report_count integer not null default 0 check (report_count >= 0),
  affected_user_count integer not null default 0 check (affected_user_count >= 0),
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  resolved_at timestamptz,
  planned_at timestamptz,
  work_started_at timestamptz,
  testing_started_at timestamptz,
  reopened_at timestamptz,
  dismissed_at timestamptz,
  duplicate_of_issue_id uuid references public.issues (id) on delete set null,
  public_resolution_note text,
  resolution_confirmation_status text not null default 'not_requested'
    check (resolution_confirmation_status in ('not_requested', 'pending', 'confirmed', 'not_fixed')),
  resolution_confirmed_at timestamptz,
  last_owner_activity_at timestamptz,
  last_reporter_activity_at timestamptz,
  critical_alert_version integer not null default 0 check (critical_alert_version >= 0),
  last_critical_alert_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, public_code),
  check (duplicate_of_issue_id is null or duplicate_of_issue_id <> id)
);

create index issues_project_status_idx on public.issues (project_id, status, last_seen_at desc);
create index issues_owner_idx on public.issues (owner_id, created_at desc);

create trigger issues_owner before insert or update of project_id on public.issues
  for each row execute function public.inherit_project_owner();
create trigger issues_touch before update on public.issues
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Report ↔ issue links (one live link per report)
-- ---------------------------------------------------------------------------

create table public.issue_reports (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  issue_id uuid not null references public.issues (id) on delete cascade,
  submission_id uuid not null unique references public.feedback_submissions (id) on delete cascade,
  similarity_score double precision check (similarity_score is null or similarity_score between 0 and 1),
  matching_reasons text[] not null default '{}',
  conflicting_evidence text[] not null default '{}',
  threshold_version text,
  grouping_method text not null default 'manual_initial'
    check (grouping_method in ('manual_initial', 'automatic', 'suggested', 'manual')),
  review_status text not null default 'accepted' check (review_status in ('accepted', 'pending', 'rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index issue_reports_issue_idx on public.issue_reports (issue_id);
create index issue_reports_owner_idx on public.issue_reports (owner_id, created_at desc);

create trigger issue_reports_owner before insert or update of project_id on public.issue_reports
  for each row execute function public.inherit_project_owner();
create trigger issue_reports_touch before update on public.issue_reports
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Duplicate suggestions
-- ---------------------------------------------------------------------------

create table public.duplicate_suggestions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  submission_id uuid not null references public.feedback_submissions (id) on delete cascade,
  source_issue_id uuid not null references public.issues (id) on delete cascade,
  candidate_issue_id uuid not null references public.issues (id) on delete cascade,
  similarity_score double precision check (similarity_score is null or similarity_score between 0 and 1),
  matching_reasons text[] not null default '{}',
  conflicting_evidence text[] not null default '{}',
  threshold_version text,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  reviewed_by uuid references auth.users (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (submission_id, candidate_issue_id)
);

create index duplicate_suggestions_owner_idx on public.duplicate_suggestions (owner_id, created_at desc);
create index duplicate_suggestions_project_status_idx on public.duplicate_suggestions (project_id, status);

create trigger duplicate_suggestions_owner before insert or update of project_id on public.duplicate_suggestions
  for each row execute function public.inherit_project_owner();
create trigger duplicate_suggestions_touch before update on public.duplicate_suggestions
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Activity history (append-only)
-- ---------------------------------------------------------------------------

create table public.activity_events (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  issue_id uuid references public.issues (id) on delete cascade,
  submission_id uuid references public.feedback_submissions (id) on delete cascade,
  event_type text not null check (char_length(event_type) between 1 and 80),
  actor_type text not null check (actor_type in ('reporter', 'owner', 'system')),
  actor_id text,
  public_message text,
  internal_message text,
  metadata jsonb,
  created_at timestamptz not null default now()
);

create index activity_events_issue_idx on public.activity_events (issue_id, created_at);
create index activity_events_submission_idx on public.activity_events (submission_id, event_type);
create index activity_events_project_idx on public.activity_events (project_id, created_at desc);
create index activity_events_recent_idx on public.activity_events (created_at desc);

create trigger activity_events_owner before insert on public.activity_events
  for each row execute function public.inherit_project_owner();

create or replace function public.forbid_activity_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Activity history is append-only' using errcode = '42501';
end;
$$;

create trigger activity_events_append_only before update on public.activity_events
  for each row execute function public.forbid_activity_update();

-- ---------------------------------------------------------------------------
-- Reporter tracking grants (only SHA-256 token hashes are stored)
-- ---------------------------------------------------------------------------

create table public.reporter_access (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  submission_id uuid not null references public.feedback_submissions (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  purpose text not null default 'initial_tracking' check (purpose in ('initial_tracking', 'email_notification')),
  notification_delivery_id uuid,
  expires_at timestamptz,
  email_updates_enabled boolean not null default false,
  last_accessed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index reporter_access_submission_idx on public.reporter_access (submission_id);

create trigger reporter_access_owner before insert on public.reporter_access
  for each row execute function public.inherit_project_owner();

-- ---------------------------------------------------------------------------
-- Owner/reporter conversation
-- ---------------------------------------------------------------------------

create table public.reporter_messages (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  submission_id uuid not null references public.feedback_submissions (id) on delete cascade,
  issue_id uuid not null references public.issues (id) on delete cascade,
  sender_type text not null check (sender_type in ('owner', 'reporter', 'system')),
  sender_user_id text,
  message_type text not null check (message_type in ('request_information', 'reporter_follow_up', 'public_update',
    'resolution_note', 'resolution_confirmation', 'reopen_explanation', 'clarification_question')),
  body text not null check (char_length(body) between 1 and 5000),
  visibility text not null check (visibility in ('public', 'internal')),
  is_read_by_owner boolean not null default false,
  is_read_by_reporter boolean not null default false,
  idempotency_key text check (idempotency_key is null or char_length(idempotency_key) <= 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index reporter_messages_idempotency_idx on public.reporter_messages (submission_id, idempotency_key)
  where idempotency_key is not null;
create index reporter_messages_issue_idx on public.reporter_messages (issue_id, created_at);
create index reporter_messages_owner_idx on public.reporter_messages (owner_id, created_at desc);

create trigger reporter_messages_owner before insert or update of project_id on public.reporter_messages
  for each row execute function public.inherit_project_owner();
create trigger reporter_messages_touch before update on public.reporter_messages
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Private screenshot evidence
-- ---------------------------------------------------------------------------

create table public.feedback_attachments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  -- Null until the draft submission is finalized.
  submission_id uuid references public.feedback_submissions (id) on delete cascade,
  submission_key text not null check (char_length(submission_key) between 1 and 100),
  attachment_key text not null check (char_length(attachment_key) between 1 and 100),
  -- Private storage object path. Never granted to browser roles.
  storage_path text,
  file_name text not null check (char_length(file_name) between 1 and 255),
  mime_type text not null check (mime_type in ('image/png', 'image/jpeg', 'image/webp')),
  size_bytes integer not null check (size_bytes between 0 and 10485760),
  width integer check (width is null or width >= 0),
  height integer check (height is null or height >= 0),
  source text not null check (source in ('browse', 'paste', 'camera', 'library')),
  reporter_message_id uuid references public.reporter_messages (id) on delete set null,
  attachment_purpose text not null default 'initial_report'
    check (attachment_purpose in ('initial_report', 'reporter_follow_up', 'owner_evidence')),
  upload_status text not null default 'pending' check (upload_status in ('pending', 'completed', 'failed', 'deleted')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, submission_key, attachment_key)
);

create index feedback_attachments_submission_idx on public.feedback_attachments (submission_id);
create index feedback_attachments_owner_idx on public.feedback_attachments (owner_id, created_at desc);
create index feedback_attachments_orphan_idx on public.feedback_attachments (created_at) where submission_id is null;

create trigger feedback_attachments_owner before insert or update of project_id on public.feedback_attachments
  for each row execute function public.inherit_project_owner();
create trigger feedback_attachments_touch before update on public.feedback_attachments
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Notification outbox
-- ---------------------------------------------------------------------------

create table public.notification_deliveries (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  issue_id uuid references public.issues (id) on delete cascade,
  submission_id uuid references public.feedback_submissions (id) on delete cascade,
  activity_event_id uuid references public.activity_events (id) on delete set null,
  reporter_message_id uuid references public.reporter_messages (id) on delete set null,
  recipient_type text not null check (recipient_type in ('owner', 'reporter')),
  template_key text not null check (template_key in ('owner_critical_issue', 'owner_reporter_reply',
    'reporter_information_requested', 'reporter_status_update', 'reporter_issue_resolved',
    'reporter_issue_reopened', 'owner_daily_digest', 'owner_weekly_intelligence')),
  channel text not null default 'email' check (channel = 'email'),
  dedupe_key text not null check (char_length(dedupe_key) between 1 and 300),
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'skipped', 'dead_letter')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  next_attempt_at timestamptz,
  last_attempt_at timestamptz,
  sending_started_at timestamptz,
  lease_expires_at timestamptz,
  sent_at timestamptz,
  last_error_code text,
  last_error_message text,
  provider_message_id text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, dedupe_key)
);

create index notification_deliveries_queue_idx on public.notification_deliveries (status, next_attempt_at)
  where status in ('pending', 'failed', 'sending');
create index notification_deliveries_owner_idx on public.notification_deliveries (owner_id, created_at desc);

create trigger notification_deliveries_owner before insert or update of project_id on public.notification_deliveries
  for each row execute function public.inherit_project_owner();
create trigger notification_deliveries_touch before update on public.notification_deliveries
  for each row execute function public.touch_updated_at();

alter table public.reporter_access
  add constraint reporter_access_delivery_fk foreign key (notification_delivery_id)
  references public.notification_deliveries (id) on delete set null;
