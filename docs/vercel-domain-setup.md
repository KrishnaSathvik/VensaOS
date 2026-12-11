# VensaOS Vercel production setup

This document prepares the official frontend origin without performing a deployment, attaching a domain, or changing DNS. The public frontend origin and the Supabase backend origin are separate: the Vite application is hosted by Vercel, while `@supabase/supabase-js` connects directly to the single `vensaos` Supabase project (`https://lawtqzgithbdfgxhxufd.supabase.co`). Do not proxy Supabase API, Edge Function, auth, realtime, or storage traffic through Vercel.

## Project configuration

- Framework preset: Vite
- Build command: `npm run build`
- Output directory: `dist`
- Production branch: `main`
- SPA routing: retain the root `vercel.json` catch-all rewrite to `/index.html`

## Environment matrix

### Local development

- Application origin: `http://localhost:<actual-dev-port>`
- Supabase backend: the linked project by default; optionally a local stack through `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY`
- Notification integration: disabled

### Vercel preview

- Runtime navigation and authentication callback: current preview origin
- Canonical production identity and durable public links: `https://vensaos.com`
- Indexing: `noindex, nofollow`
- Supabase backend: linked project; no localhost override
- Notification integration: disabled

### Vercel production

- Application and canonical origin: `https://vensaos.com`
- Supabase backend: linked project (URL and publishable key are built in; no Vercel variables are required)
- Notification integration: disabled until separately approved

Configure these project environment variables before the first production build:

```dotenv
APP_BASE_URL=https://vensaos.com
NOTIFICATION_INTEGRATION_ENABLED=false
```

Do not create `VITE_APP_BASE_URL`: the canonical origin is enforced by the shared application-origin policy, and Vite-prefixed values are browser-visible. Never add the Supabase service-role/secret key, database URL, provider credentials, or authentication tokens to Vercel frontend variables; only the publishable key may reach the browser.

For Preview, keep `NOTIFICATION_INTEGRATION_ENABLED=false` and do not point `VITE_SUPABASE_URL` at a localhost stack. Vercel system environment information is used only to apply preview `noindex`; it is never presented as a durable public link.

The Supabase Edge Functions also read `APP_BASE_URL` when constructing notification links. In the separately authorized function-deployment phase, set it as a function secret to `https://vensaos.com` while `NOTIFICATION_INTEGRATION_ENABLED` remains `false`.

## Domains after the first reviewed deployment

In Project Settings → Domains, add both domains explicitly:

- Primary production domain: `vensaos.com`
- Secondary domain: `www.vensaos.com`
- Permanent redirect: `www.vensaos.com` → `https://vensaos.com`

The application does not implement a competing domain redirect or treat `www` as a canonical origin.

## DNS and TLS after domain attachment

- Use the exact DNS records displayed by Vercel for each domain; do not substitute generic records from documentation.
- Preserve existing MX, TXT, DKIM, SPF, verification, and other email-related records.
- Verify both domains in Vercel.
- Wait for valid SSL issuance on both domains before declaring the domain live.
- Do not change DNS until the deployment and this checklist have been reviewed.

## Supabase Auth follow-up

In Supabase → Authentication → URL Configuration, set the Site URL to `https://vensaos.com` and add `https://vensaos.com/app` plus any intentionally supported preview origins to the redirect allowlist. Sign-up confirmation emails redirect to `/app`. To show a typed verification code instead of only a link, add `{{ .Token }}` to the "Confirm signup" email template; the sign-in screen accepts either. Google OAuth callbacks preserve only the current same-origin pathname; arbitrary external `returnTo`, `from`, or `next` URLs are not accepted by the application.

Do not invent callback paths or change Supabase Auth configuration without a separate hosted-configuration review.

## URL-source audit

1. Canonical public origin: `supabase/functions/_shared/configuration.ts` owns `https://vensaos.com` and the safe URL builders used by route metadata, feedback-board links, reporter tracking links, owner email links, robots, and sitemap output.
2. Current browser origin: used only for clearly local development links and same-origin authentication callbacks. Reporter environment disclosure may record the reporter-approved current page URL; it is product evidence, not an application-origin setting.
3. Supabase backend origin: `src/lib/config.ts` and `src/api/supabaseClient.ts` hold the linked project URL and publishable key (HTTPS required outside local development; secret keys are rejected). Service-worker rules keep `*.supabase.co` requests network-only.
4. Local-development origin: `VITE_SUPABASE_URL`, the Vite/Playwright loopback servers, and local validation fixtures remain intentionally local and never become production metadata or durable links.
5. Preview-deployment origin: used only for preview runtime navigation and authentication return. Preview builds retain the apex canonical identity, emit `noindex, nofollow`, and never copy a `vercel.app` URL as a permanent board or tracking link.
6. External third-party URLs: the Vercel JSON schema, XML sitemap namespace, product URL fields, and cited documentation remain external by design.
7. Historical or test fixtures: the IndexedDB database, draft-preservation event, and focused rejection fixtures remain stable technical identifiers rather than public product origins.

Clipboard actions in setup, overview, and settings all use the public-board builder. There is currently no QR generator or Web Share API implementation, so no separate QR/share URL source exists to migrate. If either feature is added later, it must consume the same public-board builder rather than `window.location.origin`.
