-- Phase 4: Vensa Intelligence Engine cost ledger. One row per model call attempt
-- (including calls blocked by a budget), written only by Edge Functions.

create table public.ai_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects (id) on delete set null,
  owner_id uuid references auth.users (id) on delete set null,
  task text not null check (task ~ '^[a-z_]{1,40}$'),
  provider text not null check (char_length(provider) between 1 and 40),
  model text not null check (char_length(model) between 1 and 80),
  outcome text not null check (outcome in ('success', 'refused', 'error', 'budget_blocked')),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  cost_usd numeric(12, 6) not null default 0 check (cost_usd >= 0),
  latency_ms integer check (latency_ms >= 0),
  error_code text check (char_length(error_code) <= 80),
  created_at timestamptz not null default now()
);

create index ai_runs_created_idx on public.ai_runs (created_at);
create index ai_runs_project_created_idx on public.ai_runs (project_id, created_at);
create index ai_runs_owner_idx on public.ai_runs (owner_id);

alter table public.ai_runs enable row level security;

-- Owners may read the cost history of their own projects; nobody writes from the browser.
create policy ai_runs_owner_select on public.ai_runs
  for select to authenticated using (owner_id = (select auth.uid()));
grant select on public.ai_runs to authenticated;

-- Spend in a window, used by the budget guard before each call.
create or replace function public.ai_spend_since(p_since timestamptz, p_project_id uuid default null)
returns numeric
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(cost_usd), 0) from public.ai_runs
  where created_at >= p_since and (p_project_id is null or project_id = p_project_id);
$$;

revoke all on function public.ai_spend_since(timestamptz, uuid) from public, anon, authenticated;
