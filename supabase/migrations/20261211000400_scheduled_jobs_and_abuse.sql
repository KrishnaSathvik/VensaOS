-- Phase 3: abuse protection (fixed-window rate limits) and scheduled jobs (pg_cron + pg_net).

-- ---------------------------------------------------------------------------
-- Rate limits. Keys are opaque: "<scope>:<sha256 of client or subject>". No raw IPs.
-- ---------------------------------------------------------------------------

create table public.rate_limit_buckets (
  bucket_key text not null check (char_length(bucket_key) between 1 and 200),
  window_start timestamptz not null,
  hits integer not null default 0 check (hits >= 0),
  primary key (bucket_key, window_start)
);

create index rate_limit_buckets_window_idx on public.rate_limit_buckets (window_start);

alter table public.rate_limit_buckets enable row level security;
-- No grants and no policies: only Edge Functions (database owner) touch this table.

-- Atomically counts one hit and reports whether the caller is still within the limit.
create or replace function public.consume_rate_limit(p_key text, p_limit integer, p_window_seconds integer)
returns table (allowed boolean, hits integer, retry_after_seconds integer)
language plpgsql
set search_path = ''
as $$
declare
  bucket timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  current_hits integer;
begin
  if p_limit < 1 or p_window_seconds < 1 then
    raise exception 'Invalid rate limit' using errcode = '22023';
  end if;
  insert into public.rate_limit_buckets as b (bucket_key, window_start, hits)
  values (p_key, bucket, 1)
  on conflict (bucket_key, window_start) do update set hits = b.hits + 1
  returning b.hits into current_hits;
  return query select current_hits <= p_limit, current_hits,
    greatest(1, ceil(extract(epoch from (bucket + make_interval(secs => p_window_seconds) - now())))::integer);
end;
$$;

revoke all on function public.consume_rate_limit(text, integer, integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Scheduled jobs. The project URL and cron secret live in Supabase Vault
-- (names `vensaos_project_url` and `vensaos_cron_secret`); until both exist the jobs do nothing.
-- ---------------------------------------------------------------------------

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create or replace function private.invoke_scheduled_function(function_name text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  secret text;
begin
  if function_name !~ '^[a-z0-9-]{1,64}$' then
    raise exception 'Invalid function name' using errcode = '22023';
  end if;
  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'vensaos_project_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'vensaos_cron_secret';
  if base_url is null or secret is null then
    return null; -- Not configured yet: scheduled work stays off.
  end if;
  return net.http_post(
    url := rtrim(base_url, '/') || '/functions/v1/' || function_name,
    headers := jsonb_build_object('content-type', 'application/json', 'x-cron-secret', secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
end;
$$;

revoke all on function private.invoke_scheduled_function(text) from public, anon, authenticated;

create or replace function private.prune_rate_limits()
returns integer
language sql
set search_path = ''
as $$
  with deleted as (
    delete from public.rate_limit_buckets where window_start < now() - interval '2 days' returning 1
  )
  select count(*)::integer from deleted;
$$;

-- Schedules are created only where pg_cron and pg_net can run (the hosted project database).
-- A local test database skips them; the functions above are still created and testable.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_available_extensions where name = 'pg_net')
     and current_database() = coalesce(current_setting('cron.database_name', true), 'postgres') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net with schema extensions;
    perform cron.schedule('vensaos-notification-queue', '*/5 * * * *',
      $job$select private.invoke_scheduled_function('process-notification-queue')$job$);
    perform cron.schedule('vensaos-daily-digests', '7 * * * *',
      $job$select private.invoke_scheduled_function('send-daily-digests')$job$);
    perform cron.schedule('vensaos-pending-feedback', '*/10 * * * *',
      $job$select private.invoke_scheduled_function('process-pending-feedback')$job$);
    perform cron.schedule('vensaos-prune-rate-limits', '23 3 * * *',
      $job$select private.prune_rate_limits()$job$);
  end if;
end;
$$;
