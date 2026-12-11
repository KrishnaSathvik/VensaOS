-- Phase 7: engineering briefs, GitHub integration, feedback widget and the ingestion API.

-- Where a report came from.
alter table public.feedback_submissions
  add column intake_channel text not null default 'public_form'
    check (intake_channel in ('public_form', 'widget', 'api'));

-- Engineering brief and linked GitHub issue.
alter table public.issues
  add column engineering_brief text check (char_length(engineering_brief) <= 20000),
  add column engineering_brief_generated_at timestamptz,
  add column github_issue_url text check (github_issue_url is null or github_issue_url ~ '^https://github\.com/'),
  add column github_issue_number integer check (github_issue_number > 0);

-- API keys for server-to-server ingestion. Only a SHA-256 hash is stored; the key is shown once.
create table public.project_api_keys (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  key_prefix text not null check (key_prefix ~ '^vsk_[A-Za-z0-9]{6}$'),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index project_api_keys_project_idx on public.project_api_keys (project_id);
create index project_api_keys_owner_idx on public.project_api_keys (owner_id);

create trigger project_api_keys_inherit_owner
  before insert or update of project_id on public.project_api_keys
  for each row execute function public.inherit_project_owner();

alter table public.project_api_keys enable row level security;
create policy project_api_keys_owner_select on public.project_api_keys
  for select to authenticated using (owner_id = (select auth.uid()));
grant select (id, project_id, owner_id, name, key_prefix, created_at, last_used_at, revoked_at)
  on public.project_api_keys to authenticated;

-- Third-party integrations. The access token is encrypted by Edge Functions (AES-GCM with a
-- function secret) and the ciphertext column is never granted to browser roles.
create table public.project_integrations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  provider text not null check (provider in ('github')),
  config jsonb not null default '{}'::jsonb,
  secret_ciphertext text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, provider)
);

create index project_integrations_owner_idx on public.project_integrations (owner_id);

create trigger project_integrations_inherit_owner
  before insert or update of project_id on public.project_integrations
  for each row execute function public.inherit_project_owner();
create trigger project_integrations_touch
  before update on public.project_integrations
  for each row execute function public.touch_updated_at();

alter table public.project_integrations enable row level security;
create policy project_integrations_owner_select on public.project_integrations
  for select to authenticated using (owner_id = (select auth.uid()));
grant select (id, project_id, owner_id, provider, config, created_at, updated_at)
  on public.project_integrations to authenticated;
