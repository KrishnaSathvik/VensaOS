# CLAUDE.md — VensaOS

Agent instructions for building **VensaOS**, a React PWA for feedback
intelligence, backed by a single Supabase Free project (`vensaos`) and hosted on Vercel. Keep this file concise; it references the specs rather
than duplicating them.

## Sources of Truth

Read these before implementing. They win over anything remembered:

1. `docs/01_product_backend.md` — product, entities, functions, priority formula
2. `docs/02_design_references.md` — design system, tokens, visual direction
3. `docs/03_uiux_flows.md` — routes, screen flows, build order
4. `docs/04_technical_decisions.md` — locked stack, AI contracts, IDs, idempotency, tokens, PWA, testing
5. `docs/free-runtime-architecture.md` — Supabase runtime, scheduled jobs, cost controls

## Locked Stack

React/Vite · TypeScript strict · Tailwind + doc-02 tokens ·
Radix/shadcn (customized) · React Router · TanStack Query · React Hook Form + Zod ·
Lucide · supabase-js · Supabase Postgres/Auth/Storage/Realtime/Edge Functions (Deno) ·
Zod-validated AI I/O through the provider-independent `LlmAdapter` with deterministic fallback · `vite-plugin-pwa` (Workbox) ·
Vitest · React Testing Library · Playwright. No global store unless a concrete
need appears. Full detail in doc 04.

## Scope

MVP scope and postponed features are defined in doc 01 §5. Do not expand product
scope. Do not create additional planning documents.

## Build Order

The first milestone is **not** the landing page. Build the vertical slice first
(doc 03 §23 / §30): a real public report enters Supabase, becomes an issue, appears
in the owner interface, is resolved, and updates the reporter tracking page. Only
then add screenshots, duplicate grouping, realtime, alerts, and PWA polish.

## Quality Gates

After each stage, run and report the results of:

```
npm run typecheck
npm test
npm run build
```

Do not claim a stage is complete without showing the command output.

## Supabase Rules

- Schema changes are SQL migrations in `supabase/migrations/`; regenerate
  `src/lib/database.types.ts` after each one. Never hand-maintain row interfaces.
- Never invent Supabase or Anthropic APIs; check current documentation when unsure.
- Enforce project isolation with RLS and column grants; recheck authorization in
  every Edge Function (`requireUser` / `requireOwnedProject`).
- Keep `process-feedback` idempotent; activity history is append-only (DB trigger).
- Store private storage paths, never public URLs; browsers get short-lived signed URLs.
- Paid AI and email stay disabled unless `AI_PROVIDER_ENABLED` / `NOTIFICATION_INTEGRATION_ENABLED`
  are explicitly approved. Tests use mocked LLM responses only.
- Backend checks: `npm run db:test:reset`, `npm run check:functions`, `npm run test:functions`
  (local PostgreSQL 16 + pgvector; no Docker).
- Do not deploy functions, change hosted secrets, or incur charges without approval.

## Reporting

At the end of each unit of work, report:

1. Files changed
2. Commands run and their results
3. Tests run and their results
4. Remaining risks or Supabase/AI uncertainties needing verification

## Git

Nothing is committed or pushed unless explicitly requested.
