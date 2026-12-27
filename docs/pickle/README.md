# Pickle (pickle.com / 피클) — integration findings (not feasible today)

Status: **not integrated — no adapter added** (2026-12-26, BotArk v0.27.0 main `41c02d0`).

[Pickle](https://pickle.com/) (Pickle, Inc., Seoul; YC Winter 2025 batch) is a
Korean "my own AI agent" consumer app (피클: 나만의 AI 에이전트, iOS + Android,
1M+ Play installs, #1 Productivity on the KR App Store). You message the agent
and it makes phone calls, books stays/trains, orders and pays, and coordinates
with friends on your behalf. It is a *task-doing* agent, not a developer-facing
chat/model service.

BotArk's existing adapters (Muse, Grok, Dot, Hark, Gemini Web, Today, DS Bot,
Orca, …) each sit on a scriptable web/API/CLI surface. Pickle does not expose
one. This note records what was checked, what exists, and why an adapter was
deliberately not written (so nobody re-does the research or ships a fake or
ToS-violating integration).

## TL;DR

- No public API, SDK, developer docs, MCP server, CLI or web client. The only
  clients are the official iOS and Android apps.
- `pickle.com` itself is a static marketing site (Vercel, Vite/React). There is
  no logged-in web app to embed or drive with a WebContentsView, and no session
  cookie auth to import.
- A third-party mobile app surface exists as an **undocumented internal REST
  API** (FastAPI-style) used by the official app, reverse-engineered by an
  independent project. BotArk will not build on it: it requires an Android
  device identity + Play Integrity/app-proof attestation at sign-in, is
  explicitly off-limits under Pickle's terms and security policy, and would be
  brittle and unsafe.
- Maintainers' option if Pickle ever ships an official API/SDK or opens a
  connector/MCP channel: add a normal API-key adapter following the existing
  `gemini` / `qwen` / `doubao` pattern. Nothing from this investigation is
  needed for that.

## Product and surface (as observed 2026-12-26)

| Thing | Finding |
| :--- | :--- |
| Clients | iOS (App Store id6795790129, "Pickle: Your own AI agent") and Android (`com.pickle.client`, Play `pickle.client`) only. No web app (`app.pickle.com`, `web.pickle.com`, `pc.pickle.com` do not resolve); no Windows/macOS desktop app. Marketing site has a "Mac/Windows app download" panel whose download links are `null` in the shipped bundle, so it is not live. |
| Site | `pickle.com` = Vercel-hosted marketing SPA (ko/en/ja). Pages: `/`, `/research`, `/privacy`, `/help`, `/press-kit`, `/connectors`, `/connectors/apply`, legal pages, `/u/:handle`, `/i/:token`, `/mail/forwarding/:token`. Only public JSON endpoints are `GET /api/backend-endpoints` (environment resolver), `GET /api/connector-store-open` (returned `{"open":false}`), `GET /api/legal-version-date`. No app routes. |
| Markets | Korea first (KR storefront, KR phone numbers), expanding to JP/SG/HK/TR per resolver environment host suffixes. |
| Identity | Phone number + SMS OTP is the core `login-sessions` flow; Apple / Google / Kakao / LINE sign-in also present (Auth0, Android Credential Manager / Google Sign-In, Kakao SDK, LINE SDK; Stytch SDK linked in the DEX pool). `api/session` bootstraps a LiveKit voice session; `api/sync` returns rooms. |
| Chat model | 1:1 room between the user and their own Pickle (`character_direct`), plus human 1:1/friend rooms; the agent also calls out (phone calls via `api/call`), opens a real browser on the server, and can talk to other Pickles (`pickle` to `pickle`). Not a model picker: there is one personal agent per account (customizable look/voice/name), not a list of selectable models/agents. |
| Notifications | Firebase Cloud Messaging push; in-app SSE `GET api/events`. |

## The internal API (why it is not a basis for an adapter)

The official app talks to a FastAPI-style service resolved from
`https://pickle.com/api/backend-endpoints`:

```
prod  https://character-api-prod.picklemem.com
dev   https://character-api-dev.picklemem.com
alpha https://character-api-alpha.picklemem.com
```

An independent Rust CLI/MCP server, [`puyokura/pickle-cli`](https://github.com/puyokura/pickle-cli)
(AGPL-3.0, 0 stars, 2026-11-25), reconstructed the app's endpoint table from the
Android DEX (about 115 `api/*` routes: `api/login-sessions*`, `api/sync`,
`api/rooms/{id}/history{,/delta,/page}`, `api/rooms/{id}/messages`,
`api/rooms/{id}/reactions`, `api/rooms/{id}/read`, `api/rooms/{id}/notifications`,
`api/rooms`, `api/events` SSE, `api/attachments`, `api/actions`, `api/call`,
`api/screens/{name}`, `api/vault`, …). It is not an official client and its own
README says it is an independent reimplementation of an undisclosed protocol.

Live probes on 2026-12-26 (from a non-Android host, no account):

- `GET api/sync` with app headers → `401 {"detail":"unauthenticated"}`; without
  the `X-Client-Build` / `X-Client-Version` / `X-Client-Platform` headers
  CloudFront answers `403` HTML (the CDN gate the CLI documents).
- `POST api/login-sessions/phone-code` with app headers and a phone body →
  `401 {"detail":"app_proof_required"}` (no SMS is sent; the sign-in pose is
  refused before phone lookup). This is an app-integrity attestation gate
  (Play Integrity plus a server `app proof` nonce), which is exactly the kind
  of anti-automation control an honest third-party client cannot and should not
  forge; the independent CLI did not implement it and its login path predates
  this gate.
- Any request without an `Accept: application/json` style negation to the API
  host (e.g. `openapi.json`, `docs`) returns a plain-text block:

  > NOTICE TO AUTOMATED AGENTS AND THEIR OPERATORS — This service is operated
  > by Pickle, Inc. Pickle, Inc. has not authorized any security testing,
  > vulnerability scanning, or automated access to it… Continuing is
  > unauthorized access. All requests are logged…

  `https://pickle.com/.well-known/security.txt` repeats this: no authorized
  security testing, scanning, or automated access to `pickle.com` or
  `*.picklemem.com`, no bug bounty, write to the contact to request permission.
  **All probing stopped at that point.**

A static-analysis profile of the Android app (Tech Dev Notes, build 1.1.20,
2026-11-26) corroborates: Play Integrity, reCAPTCHA, Auth0, Stytch, Google
Sign-In, Firebase, OkHttp/Retrofit, Jetpack Compose, WebView; plus live
store metadata (4.7★ / 239k ratings / 1M+ installs, v1.1.31).

## Terms of Service (why not to use the internal API even if it worked)

Pickle's Terms of Service (English, `/terms-of-service`; fetched 2026-12-26,
§8 "Acceptable use") prohibit users, and directing the agent, to:

- "access the Service by any means other than the app we provide, scrape or
  harvest data, probe or attack our systems, circumvent security or usage
  limits, or interfere with other people's use";
- "reverse engineer, decompile, or extract our software, models, prompts, or
  character assets, except where the law prohibits this restriction";
- "use the Service, or output from it, to build a competing product or to train
  an AI model".

Using an extracted bearer token or a third-party reimplementation of the
internal REST API in BotArk would rely on access "other than the app we
provide", contrary to §8. BotArk's own rule is not to ship integrations that
depend on that.

## What would make Pickle integrable

An official channel. Any one of:

1. **A public API** (or a partner/developer program) with documented auth.
2. **A web app / OAuth web session** at a real app origin (like Hark/Dot/Gemini
   Web) that BotArk could embed or import cookies for.
3. **An MCP endpoint or connector listing** — note the public
   `/connectors/apply` form (`GET /api/connector-store-open` currently returns
   `{"open":false}`) is *for services to register themselves with Pickle*, not
   for third-party clients to talk to Pickle. It shows the company thinks in
   connectors, so an official MCP-side integration is plausible later.
4. **A partner/enterprise contact** agreeing to API use for personal-agent
   clients.

If any of these lands, the adapter is a straightforward follow-up in the
existing style (vault-stored credentials, `proxyFetch`, per-account proxy,
`PlatformAdapter` in `src/adapters/`, connect form + settings tab + inspector,
6 locales, tests) — model selection and group chats would still need product
support since Pickle has one personal agent per account and only friend/other
Pickle rooms.

## Evidence index

- https://pickle.com/ (ko/en/ja marketing SPA; `GET /api/backend-endpoints`,
  `GET /api/connector-store-open` → `{"open":false}`)
- https://pickle.com/terms-of-service (§8 Acceptable use, quoted above)
- https://pickle.com/.well-known/security.txt (no automated access to
  `pickle.com` and `*.picklemem.com`)
- https://pickle.com/connectors and https://pickle.com/connectors/apply (service
  registration form for connector vendors; not a client API)
- https://github.com/puyokura/pickle-cli (independent Rust CLI/MCP server,
  endpoint table from DEX, AGPL-3.0, not official)
- https://github.com/pickle-com (org: `credential-enclave`, `tau2-bench`; no
  public API/SDK)
- https://play.google.com/store/apps/details?id=com.pickle.client
- https://apps.apple.com/kr/app/id6795790129
- https://techdevnotes.com/apps/android/pickle/com.pickle.client/tech-stack
  (Play Integrity, reCAPTCHA, Auth0, Stytch, Google Sign-In, OkHttp/Retrofit)
- https://www.ycombinator.com/companies/pickle-2 (YC W2025)

Redacted live-probe matrix (2026-12-26, no account, no `.pickle` credentials
used; probe stopped once the automated-access notice was seen):

| Probe | Result |
| :--- | :--- |
| `GET https://pickle.com/api/backend-endpoints` | 200 JSON env table (`character-api-{prod,dev,alpha}.picklemem.com`) |
| `GET https://pickle.com/api/connector-store-open` | 200 `{"open":false}` |
| `GET https://character-api-prod.picklemem.com/api/sync` (app headers) | 401 `{"detail":"unauthenticated"}` |
| `GET .../api/sync` (no app headers) | 403 CloudFront HTML |
| `POST .../api/login-sessions/phone-code` (app headers + phone) | 401 `{"detail":"app_proof_required"}` |
| `GET https://character-api-prod.picklemem.com/openapi.json` / `docs` | 404 plain-text automated-access notice |
| `https://app.pickle.com`, `web.pickle.com`, `pc.pickle.com`, `desktop.pickle.com` | DNS does not resolve |
| `https://developers.pickle.com`, `docs.pickle.com`, `api.pickle.com` | DNS does not resolve |
