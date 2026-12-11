# VensaOS

Feedback intelligence for product teams.

One public feedback link for users. One evidence-based workspace that shows product teams what to fix next.

Three people can describe the same bug differently. VensaOS classifies the reports, groups related ones by meaning, recalculates priority from affected users and impact, and keeps the original evidence attached while the team resolves the issue and closes the loop with reporters.

## Live product

| Surface | URL |
| --- | --- |
| Landing | https://vensaos.com/ |
| Interactive demo | https://vensaos.com/demo |
| Public feedback board (TrailVerse Demo) | https://vensaos.com/f/trailverse-demo |
| Workspace | https://vensaos.com/app |
| Privacy · Terms · Security | `/privacy` · `/terms` · `/security` |

`www.vensaos.com` permanently redirects to the apex domain.

## Product loop

```text
Collect → Understand → Group → Prioritize → Resolve → Close the loop
```

- **Reporters** submit without an account (public form, embeddable widget or your backend through the ingestion API). They get a private tracking page, can answer follow-up questions and confirm whether a fix worked.
- **Teams** see an Overview with proactive insights and Ask Vensa, an exceptions Inbox, Issues as the main queue and Resolved history. Owners invite members with single-use links. Members triage and resolve; settings, integrations, API keys and the team stay with the owner.
- **Vensa Intelligence** classifies reports, reads screenshots, groups duplicates with hybrid search (full-text + `gte-small` embeddings), learns from owner corrections, asks reporters for missing details, detects regressions, writes engineering briefs and sends a weekly report. Every AI step is Zod-validated and has a deterministic fallback, so the product works with paid AI switched off.
- **Integrations**: GitHub issues from engineering briefs, the feedback widget, the ingestion API and a read-only MCP server for coding agents.

## Architecture

- **Frontend**: React/Vite + TypeScript (strict), Tailwind with tokens from `docs/02_design_references.md`, React Router, TanStack Query, React Hook Form + Zod, `vite-plugin-pwa`. Hosted on Vercel.
- **Backend**: one Supabase Free project (`vensaos`): Postgres with RLS and column grants, Auth, a private Storage bucket, Realtime, Deno Edge Functions, `pg_cron` + `pg_net` scheduled jobs, Vault, `pgvector`.
- **AI**: a provider-independent `LlmAdapter` (Claude Haiku 5.5 by default) wrapped by the intelligence engine: per-task routing, daily/monthly/per-project budget caps and an `ai_runs` cost ledger. Embeddings use Supabase's built-in `gte-small` and cost nothing.

Details: `docs/04_technical_decisions.md` and `docs/free-runtime-architecture.md`.

## Local development

```bash
npm install
cp .env.example .env.local
npm run dev
```

The frontend talks to the linked `vensaos` project by default. Leave `NOTIFICATION_INTEGRATION_ENABLED` and `AI_PROVIDER_ENABLED` off for local work.

### Verification

```bash
npm run typecheck
npm test
npm run build
```

Backend checks run against a local PostgreSQL 16 with pgvector (no Docker):

```bash
npm run db:test:reset
npm run check:functions
npm run test:functions
```

Function tests use mocked model responses only. `npm run eval:ai` scores classification on labelled cases with the deterministic engine; it makes real (billed) calls only with `AI_EVAL_LIVE=true` and AI enabled.

`npm run test:e2e` and `npm run release:check` cover the built app; `release:check` forces notification delivery off.

## Specs

Sources of truth for product, design, flows and technical decisions:

1. `docs/01_product_backend.md`
2. `docs/02_design_references.md`
3. `docs/03_uiux_flows.md`
4. `docs/04_technical_decisions.md`
5. `docs/free-runtime-architecture.md`

## Operations

Schema changes are SQL migrations in `supabase/migrations/`; regenerate `src/lib/database.types.ts` after each one.

```bash
supabase functions deploy
supabase secrets set APP_BASE_URL=https://vensaos.com CRON_SECRET=... ABUSE_HASH_SALT=... INTEGRATION_ENCRYPTION_KEY=...
```

Scheduled jobs stay idle until the Vault secrets `vensaos_project_url` and `vensaos_cron_secret` exist. Deploy, change secrets or enable paid AI/email only with explicit approval.

## Known limitations

- Supabase Free pauses a project after a week without activity; restore it from the dashboard.
- Real outbound email requires the delivery gate, a Resend key and per-project settings; Free-tier email volumes are small.
- Owner emails (alerts, digests, weekly report) go to the project owner only.
