# VensaOS 2.0

## Platform

VensaOS now runs on one Supabase Free project (`vensaos`) with the frontend on Vercel. Base44 is removed entirely: its SDK, configuration, functions, entities and branding. The database started clean; no Base44 data was migrated.

- Postgres schema with RLS, column grants, integrity triggers and append-only activity history
- Supabase Auth, a private Storage bucket with signed URLs, Realtime owner views
- Edge Functions with authorization rechecked in every handler
- `pg_cron` scheduled jobs (notifications, digests, pending-feedback retries, weekly reports, rate-limit pruning) and database-backed abuse limits

## Vensa Intelligence

- Per-task model routing, daily/monthly/per-project budget caps and an `ai_runs` cost ledger; evaluation harness (`npm run eval:ai`)
- Hybrid duplicate detection: heuristics + full-text + `gte-small` embeddings with rank fusion
- Project learning from owner corrections and grouping reviews
- Screenshot reading and reporter follow-up questions (opt-in per project)
- Engineering briefs and one-click GitHub issues
- Regression detection: a new report matching a resolved issue reopens it
- Ask Vensa, proactive insights and an optional weekly intelligence email

Paid AI stays off by default; every feature has a deterministic fallback.

## Collection and integrations

- Embeddable feedback widget, ingestion API with hashed project API keys
- Read-only MCP server for coding agents and assistants
- Team workspaces: single-use invitation links; members triage and resolve, owners keep settings, integrations, keys and the team

## Storage

Deleting a project removes its private files from Storage as well as its records.

## Verification boundary

Edge Functions, secrets, Vault entries, Auth URL settings and the Vercel environment still need to be deployed or configured with approval. Real email and paid AI remain disabled.
