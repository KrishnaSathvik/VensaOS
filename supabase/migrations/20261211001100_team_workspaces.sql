-- Phase 9: team workspaces. A project keeps one owner (billing-free, settings, integrations,
-- API keys, deletion and team management) and can add members who triage and resolve
-- feedback. Browsers only read; every write still goes through an Edge Function that
-- rechecks access.

create table public.project_members (
  project_id uuid not null references public.projects (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('member')),
  invited_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (project_id, user_id)
);
create index project_members_user_idx on public.project_members (user_id);
create index project_members_invited_by_idx on public.project_members (invited_by);
alter table public.project_members enable row level security;

-- Single-use invitation links. Only the SHA-256 of the token is stored.
create table public.project_invitations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid not null references auth.users (id) on delete cascade,
  expires_at timestamptz not null,
  accepted_by uuid references auth.users (id) on delete set null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index project_invitations_project_idx on public.project_invitations (project_id, created_at desc);
create index project_invitations_owner_idx on public.project_invitations (owner_id);
create index project_invitations_created_by_idx on public.project_invitations (created_by);
create index project_invitations_accepted_by_idx on public.project_invitations (accepted_by);
create trigger project_invitations_inherit_owner before insert or update of project_id on public.project_invitations
  for each row execute function public.inherit_project_owner();
alter table public.project_invitations enable row level security;
-- Members and invitations are managed by the manage-team function only: no browser grants.

-- Projects the signed-in user can open. Lives in a schema the Data API does not expose;
-- security definer so policies can consult membership without recursive RLS.
create schema if not exists access;
revoke all on schema access from public, anon;
grant usage on schema access to authenticated, service_role;

create or replace function access.accessible_project_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.id from public.projects p where p.owner_id = (select auth.uid())
  union
  select m.project_id from public.project_members m where m.user_id = (select auth.uid())
$$;
revoke all on function access.accessible_project_ids() from public, anon;
grant execute on function access.accessible_project_ids() to authenticated, service_role;

-- Read policies: owner or member. Owner-only data (notifications, AI cost ledger, API keys,
-- integrations) keeps its owner-only policies.
drop policy projects_owner_select on public.projects;
-- The direct owner check also lets `insert … returning` see a project created in the same
-- statement, which the stable membership function cannot.
create policy projects_member_select on public.projects
  for select to authenticated
  using (owner_id = (select auth.uid()) or id in (select access.accessible_project_ids()));

drop policy feedback_submissions_owner_select on public.feedback_submissions;
create policy feedback_submissions_member_select on public.feedback_submissions
  for select to authenticated using (project_id in (select access.accessible_project_ids()));

drop policy issues_owner_select on public.issues;
create policy issues_member_select on public.issues
  for select to authenticated using (project_id in (select access.accessible_project_ids()));

drop policy issue_reports_owner_select on public.issue_reports;
create policy issue_reports_member_select on public.issue_reports
  for select to authenticated using (project_id in (select access.accessible_project_ids()));

drop policy duplicate_suggestions_owner_select on public.duplicate_suggestions;
create policy duplicate_suggestions_member_select on public.duplicate_suggestions
  for select to authenticated using (project_id in (select access.accessible_project_ids()));

drop policy activity_events_owner_select on public.activity_events;
create policy activity_events_member_select on public.activity_events
  for select to authenticated using (project_id in (select access.accessible_project_ids()));

drop policy reporter_messages_owner_select on public.reporter_messages;
create policy reporter_messages_member_select on public.reporter_messages
  for select to authenticated using (project_id in (select access.accessible_project_ids()));

drop policy feedback_attachments_owner_select on public.feedback_attachments;
create policy feedback_attachments_member_select on public.feedback_attachments
  for select to authenticated using (project_id in (select access.accessible_project_ids()));
