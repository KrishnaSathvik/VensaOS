# Free-runtime architecture

VensaOS runs on one Supabase Free project (`vensaos`) and the existing Vercel plan.
Nothing in the runtime requires a paid service. Paid AI and real email are optional
and stay off until explicitly approved.

## Components

| Concern | Supabase feature |
| --- | --- |
| Data, tenant isolation | Postgres with RLS, column grants and integrity triggers |
| Accounts | Supabase Auth (email + password, magic-link confirmation) |
| Screenshots | Private Storage bucket `feedback-attachments`; browsers get short-lived signed URLs |
| Live owner views | Realtime `postgres_changes` (RLS-filtered) plus visible-tab polling |
| Business logic | Deno Edge Functions (`supabase/functions/*`), each rechecking authorization |
| Scheduled work | `pg_cron` → `private.invoke_scheduled_function` → `pg_net` POST with `x-cron-secret` |
| Secrets for jobs | Vault (`vensaos_project_url`, `vensaos_cron_secret`) |
| Semantic search | `pgvector` (`extensions` schema) + built-in `gte-small` embeddings |
| Keyword search | PostgreSQL full-text search (`issue_search.search_tsv`) |

## Submission processing

```text
Reporter submits (form, widget or ingestion API)
        ↓
submit-feedback / ingest-feedback validates, rate-limits and commits the report
        ↓
processFeedbackSubmission(...) runs in the same request
        ↓
screenshot reading → classification → hybrid candidate retrieval →
duplicate decision → issue creation / grouping / regression reopen → priority
        ↓
optional reporter follow-up question → tracking response
```

Processing is idempotent (an atomic lease per submission). If inline processing does
not finish, `process-pending-feedback` (every 10 minutes) retries pending, failed
(up to 3 attempts) and stale submissions and backfills missing embeddings.

## Scheduled jobs

| Job | Schedule | Function |
| --- | --- | --- |
| `vensaos-notification-queue` | every 5 minutes | `process-notification-queue` |
| `vensaos-daily-digests` | hourly at :07 | `send-daily-digests` |
| `vensaos-pending-feedback` | every 10 minutes | `process-pending-feedback` |
| `vensaos-weekly-reports` | hourly at :41 | `send-weekly-reports` (Mondays, owner's digest hour) |
| `vensaos-prune-rate-limits` | daily at 03:23 | SQL only |

Jobs do nothing until both Vault secrets exist, and functions reject calls without
the matching `CRON_SECRET`. `run-free-maintenance` still runs from owner activity as
a backup, guarded by a database lease.

## AI and cost controls

Every AI step goes through the provider-independent `LlmAdapter`. The intelligence
engine adds:

* **Routing**: each task (`classification`, `duplicate_decision`, `screenshot_analysis`,
  `clarification`, `engineering_brief`, `ask`, `insights`, `weekly_report`) has a model,
  effort and output-token cap. Defaults use Claude Haiku 5.5; `AI_ROUTE_OVERRIDES`
  can change a route to another known model.
* **Budgets**: monthly, daily and per-project daily caps in USD (`AI_*_BUDGET_USD`),
  checked against the `ai_runs` ledger before every call. Over budget, the call is
  refused and the deterministic path runs.
* **Ledger**: `ai_runs` records task, model, tokens, cost, latency and outcome.
  Owners can read their own rows.

With `AI_PROVIDER_ENABLED` off (the default), no model is called:

* keyword classification and severity, learned project corrections
* hybrid retrieval (heuristics, full-text, embeddings) with conservative grouping thresholds
* template follow-up questions, engineering briefs, Ask answers and weekly summaries
* the deterministic priority formula (AI never chooses priority)

Embeddings (`gte-small`) run inside Edge Functions at no cost. If they are unavailable,
retrieval uses full-text and heuristics only.

## Abuse protection

`public.consume_rate_limit` keeps fixed-window counters in `rate_limit_buckets`
(per client, per project, per tracking token, per API key, per owner for Ask Vensa,
per key for MCP). Limits answer `429` with `Retry-After`. Client identities are
hashed with `ABUSE_HASH_SALT`. Request bodies are size-limited before parsing.

## Email

Outbox records, consent, templates, retries and reconciliation are always on.
Delivery needs all of: `NOTIFICATION_INTEGRATION_ENABLED=true`, a `RESEND_API_KEY`
and the project's delivery setting. Otherwise deliveries are recorded as skipped,
never as sent.

## Limitations accepted for the free plan

* A project with no activity for a week is paused by Supabase and must be restored.
* No staging project, backups beyond the plan's default, or redundancy.
* Free-tier email volumes are small; real email stays off until approved.
* Edge Function cold starts add latency to the first request after idle.
