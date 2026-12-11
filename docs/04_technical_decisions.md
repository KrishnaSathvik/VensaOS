# VensaOS

## Branding decision

VensaOS is the public product brand and is positioned as a feedback intelligence platform. It is not a literal operating system.

The phrase “feedback inbox” may remain when it generically describes the workflow. Function directories, database fields, API contracts, routes, and tracking-token formats keep their existing technical names.

## Technical Decisions

**Document:** 4 of 4
**Status:** Locked implementation contract
**Last updated:** December 11, 2026 (VensaOS 2.0, Supabase)

This document locks the *how*. Documents 01–03 own the *what* (product, design,
flows). Where this document and 01–03 disagree on a mechanism, this document
wins. Do not expand product scope here.

---

## 1. Frontend Stack

```text
Scaffold:        Vite + React (existing app)
Language:        TypeScript, strict mode
Styling:         Tailwind CSS with the design tokens from document 02
Components:      Radix / shadcn primitives, customized to the VensaOS design
Routing:         React Router
Server data:     TanStack Query
Forms:           React Hook Form + Zod
Icons:           Lucide
Client state:    Local component state and URL state first
Global store:    No Zustand (or other global store) unless implementation reveals a concrete need
AI validation:   Zod schemas with safe fallback
Backend:         Supabase Free project `vensaos`: Postgres, Auth, Storage,
                 Realtime, Edge Functions (Deno), pg_cron, pgvector
Client:          supabase-js (`src/lib/supabase.ts`, `src/lib/api.ts`)
Hosting:         Vercel (existing plan)
```

Rationale: one free Supabase project covers data, auth, files, realtime,
functions and scheduling with standard Postgres security (RLS, grants,
triggers). Local backend checks use PostgreSQL 16 + pgvector and Deno via
`npx`; no Docker and no CI service are required.

---

## 2. PWA

```text
Library:         vite-plugin-pwa
Strategy:        Workbox generateSW
Caching:         App-shell caching
Offline:         Offline fallback page
Drafts:          Local preservation of unfinished public feedback drafts
Integrity:       No false "submitted" state while offline
```

---

## 3. Testing

```text
Unit:            Vitest
UI:              React Testing Library
End-to-end:      Playwright
```

Critical Playwright flows:

1. Create project
2. Submit public feedback
3. Convert report into issue
4. Group three duplicate reports
5. Keep unrelated report separate
6. Resolve issue
7. Verify tracking-page update
8. Verify project isolation between owners

---

## 4. Priority Formula

Locked in `docs/01_product_backend.md` §15. Summary:

```text
priorityScore = min(
  severityWeight
  + frequencyWeight            // (reportCount - 1) × 5, capped at 25
  + reproducibilityWeight      // confirmed 10, likely 5, unknown 0
  + rapidSpikeWeight           // +8 when ≥3 reports within 60 minutes
  + recentActivityWeight       // +5 when lastSeenAt within 24 hours
  + coreWorkflowWeight         // +15 when a core workflow is blocked
  + reopenedWeight,            // +12 when a resolved issue is reopened
  100
)
```

Severity weights: critical 50, high 30, medium 15, low 5.
Store the contributing factors in `priorityExplanation[]`.

---

## 5. Public Issue ID Strategy

```text
Internal identity:   Postgres `uuid` primary key (all relationships use this)
Public issue code:   FI- followed by 6 uppercase Crockford Base32 characters
Example:             FI-7K2M9A
```

Rules:

- Generate the public code inside the backend function.
- Crockford Base32 alphabet, uppercase, 6 characters.
- Check for collision **within the project** before creating the issue; regenerate on collision.
- Never build per-project atomic counters for the MVP.

---

## 6. Report-Analysis Contract

`process-feedback` stage one. Validate model output with a Zod schema equivalent
to:

```ts
{
  summary: string,
  feedbackType: "bug" | "feature" | "general",
  category:
    | "ui_ux"
    | "functionality"
    | "performance"
    | "authentication"
    | "data"
    | "content"
    | "other",
  productArea: string,
  severity: "critical" | "high" | "medium" | "low",
  severityReasons: string[],
  keywords: string[],
  reproducibility: "confirmed" | "likely" | "unknown",
  coreWorkflowBlocked: boolean,
  confidence: number
}
```

Constraints:

- Summary maximum ~180 characters.
- Maximum 8 keywords.
- Confidence between 0 and 1.
- Preserve the reporter's original text separately; never overwrite `description`.
- Invalid model output must fail safely and leave the report reviewable.

---

## 7. Duplicate-Decision Contract

`process-feedback` stage two, run only when candidate issues exist. Validate with
a Zod schema equivalent to:

```ts
{
  candidateIssueId: string | null,
  sameUnderlyingIssue: boolean,
  decision: "auto_group" | "suggest" | "separate",
  confidence: number,
  matchingReasons: string[],
  conflictingEvidence: string[]
}
```

Thresholds (enforced by the backend, **not** by trusting the model's `decision`):

```text
>= 0.85     → auto_group
0.65–0.84   → suggest
< 0.65      → separate
```

---

## 8. Idempotency

The frontend generates a UUID `submissionKey` when a draft begins. Add
`submissionKey` to the `FeedbackSubmission` entity.

`submit-feedback` must:

1. Search the same project for an existing `submissionKey`.
2. Return the existing result when found.
3. Create only when no matching record exists.
4. Never duplicate a reporter access record on retries.

---

## 9. Reporter Tracking Token

```text
Generation:      32 cryptographically random bytes
Raw token:       Base64url encoded, returned to the reporter only once
Stored value:    SHA-256 hash in ReporterAccess (never store the raw token)
Expiration:      Default 30 days
```

---

## 10. Abuse Protection

Competition MVP scope:

- Validate all input server-side.
- Strict text and file size limits.
- MIME allowlist for screenshots.
- Honeypot field.
- Submission idempotency (see §8).
- Project-level submission cooldown.
- Optional Cloudflare Turnstile if time permits.

Rate limits are fixed-window counters in Postgres (`public.consume_rate_limit`)
keyed by hashed client identity, project, tracking token, API key or owner.
Do not build a distributed rate-limiting platform.

---

## 11. Processing Architecture

Two stages:

1. Structured report analysis (§6).
2. Candidate issue comparison (§7), **only when candidate issues exist**.

Before the model comparison, filter candidates deterministically:

- Filter by project.
- Filter by active/recent status.
- Prefer same product area.
- Prefer same page path.
- Limit candidate count.

Use deterministic fallbacks when AI parsing fails. `process-feedback` must be
idempotent — re-running must not create duplicate links or inflate report counts.

---

## 12. Supabase Rules

- Schema changes are SQL migrations in `supabase/migrations/`; regenerate
  `src/lib/database.types.ts`; do not hand-maintain row interfaces.
- Use RLS and column grants for project isolation (owner or team member).
- Use service-role access only inside trusted backend functions.
- Recheck authorization inside every privileged function.
- Keep `process-feedback` idempotent.
- Preserve immutable activity history.
- Store private file references, not permanent public URLs.
- Browsers receive short-lived signed URLs only.
- Test hosted function execution after deployment; see
  `docs/free-runtime-architecture.md`.

---

## 13. Local vs Deployed Behavior

| Capability | Local checks | Deployed (Supabase Free) |
|---|---|---|
| Schema, RLS, triggers | PostgreSQL 16 + pgvector (`npm run db:test:reset`) | Postgres 17 |
| Edge Functions | `npm run test:functions` (Deno, mocked AI and email) | Deployed functions |
| Auth, Storage, Realtime | Stubbed schemas in `supabase/tests/local-supabase-stub.sql` | Real services |
| Scheduled jobs | Handlers called directly in tests | `pg_cron` + `pg_net`, needs Vault secrets |
| Embeddings | Deterministic hashing embedder | `gte-small` |
| Paid AI / email | Never called | Off until approved |

Core processing is invoked directly from submit/ingest and owner retry;
`process-pending-feedback` retries anything left behind.

---

## 14. Vensa Intelligence (2.0)

All AI goes through `LlmAdapter` wrapped by `createIntelligence`, which adds
per-task routing, budget checks and the `ai_runs` ledger. Every task validates
output with Zod and has a deterministic fallback.

| Task | Effort | Max output tokens | Output schema |
|---|---|---|---|
| `classification` | low | 2000 | §6 |
| `duplicate_decision` | low | 1500 | §7 |
| `screenshot_analysis` | low | 1500 | visible text, error messages, UI area |
| `clarification` | low | 800 | `{ question }` or none |
| `engineering_brief` | medium | 3000 | brief sections |
| `ask` | medium | 2000 | `{ answer, citedIssueIds[] }` (citations filtered to context) |
| `insights` | medium | 3000 | narrative only; insights are computed |
| `weekly_report` | medium | 3000 | `{ narrative }` |

Default model: Claude Haiku 5.5 for every task; `AI_ROUTE_OVERRIDES` may change a
route. Budgets: `AI_DAILY_BUDGET_USD` (0.5), `AI_MONTHLY_BUDGET_USD` (5),
`AI_PROJECT_DAILY_BUDGET_USD` (0.2). `AI_PROVIDER_ENABLED=false` by default.
Reporter text is always wrapped as untrusted input.

Retrieval: candidates are ranked by reciprocal rank fusion over heuristics,
full-text (`issue_search`) and `gte-small` embeddings (384 dims, pgvector).
Owner corrections become per-project learned signals.

Regressions: a report auto-grouped into a resolved issue reopens it
(`regression_count`, `last_regression_at`, activity `regression_detected`).

External access:

- Ingestion API and widget: project API keys `vsk_…`, stored as SHA-256 hashes.
- MCP server (`/functions/v1/mcp`): read-only tools `search_issues`, `get_issue`,
  `list_priority_issues`, `get_insights`; same API keys; rate-limited per key.
- GitHub: owner-stored token encrypted with `INTEGRATION_ENCRYPTION_KEY`.

Teams: `project_members` (role `member`) and single-use, hashed, 7-day
`project_invitations`. Members read and triage; settings, integrations, keys,
team, notifications and deletion stay owner-only.
