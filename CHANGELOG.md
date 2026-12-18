# Changelog

All notable changes to **BotArk** (formerly BotHub) are documented in this file.

## [Unreleased]

### Added

- **Gemini Web (`gemini.google.com`) alongside Gemini API Key** (Issue #92): adds a separate `gemini-web` platform using the Antigravity-style isolated Chromium partition login (or cURL / Cookie / JSON import with rollback on failed verification), multi-account Google `authuser` probing, main-process `SAPISIDHASH` signing, BardChatUi bootstrap (`WIZ_global_data` / `AF_initDataCallback`) extraction, incremental `batchexecute` framing and `StreamGenerate` (`hNvQHb`) stream reassembly with history fallback recovery, cloud conversation list / history / rename / delete, optional Gem (`gemini.google.com/gem/...`) targeting, authenticated Google-media proxy preview (`fetchMedia`) under renderer CSP, stop-generation and session-expired / rate-limit / network error handling, collaboration-room support with post-acceptance `no-reply` semantics, and zh/en onboarding & settings distinguishing **Gemini 网页版** from **Google Gemini (API Key)**. Existing `gemini` API Key bots, vault keys, and local SQLite sessions are untouched; `gemini-web` is gated as desktop-only alongside `gemini` until companion apps decode it in their platform enum. Shared Google first-party auth and cookie-import helpers are factored out and reused by Antigravity and Gemini Web. Protocol parsing, stream reassembly, normalization, credential import, media proxy, adapter behavior, registration, mobile gating, and Gemini API Key coexistence are covered by fixture unit tests; live Google-account sign-in and current RPC IDs still require manual verification (see `docs/gemini-web/README.md`).
- **Orca bots on the iOS & Android companions**: Orca bots, account status, and Home-chat history now sync over the LAN Mobile Sync bridge, and phone sends relay through the desktop Orca adapter. Sync is capability-gated for backward compatibility — updated apps advertise `orca-platform-v1` (WebSocket `caps`/`hello`, plus `caps` on the pair and snapshot HTTP endpoints), while older builds, whose platform enum cannot decode `orca`, receive snapshots with Orca stripped, full filtered snapshots instead of snapshot patches, and no Orca live events; the offline `.botark-sync` bundle omits Orca for the same reason.
- **Create desktop collaboration rooms from iOS & Android** (Issue #110): the Rooms tab on both companions gains a **New Collaboration Room** flow while paired with an updated desktop — optional room name and initial goal/brief, 2–6 connected room-eligible desktop bots (Orca 1-1 bots and phone-local standalone bots excluded), `auto` / `manual` reply mode, and a 1–24 turn limit — and opens the new room immediately. Room creation reuses the desktop renderer's `addRoom` + `submitBrief` path over authenticated, idempotent `POST /api/mobile/v1/rooms`, gated by the `room-create-v1` capability so older desktops hide the entry and older phones receive byte-identical payloads.

## [0.21.0] - 2026-12-14

### Added

- **Native Orca bot adapter via the `orca` CLI** (#125, closes #124): manage local and paired-host (`--environment`) Orca bots alongside Grok Bot and Meta Muse through the documented `orca` CLI (`orca status`, `bot list`, `bot chats`, `agent send`/`wait`/`read`, JSON output, no shell interpolation, no stored credentials), targeting each bot's Home chat with hardened CLI flag validation and well-known CLI path probing. Home-chat history syncs into BotArk on select/connect/focus and every 30s while selected with stable sliding-window ID reconciliation so repeated messages never collide or duplicate; accepted-before-reply semantics ensure a timed-out wait never re-sends, Stop cancels in-flight CLI runs, IPC sender validation is enforced, and mobile platforms remain gated as desktop-only. CLI JSON schemas were verified against Orca v1.4.305 and v1.4.309 (see `docs/orca/README.md`).
- **ChatGPT / Dot MCP dispatch connector** (#122, Issue #109): opt-in Settings tab to delegate single tasks from a native Dot/ChatGPT chat to allowlisted Grok Bot agents via an authenticated temporary HTTPS MCP tunnel (`list_agents`, `delegate_task`, `get_task_result`), with isolated fresh conversations, optional per-task desktop confirmation, and 15-minute idle auto-close.

### Performance

- **Incremental mobile sync snapshots & dirty-section patches** (#131): consecutive mobile snapshots now share unchanged sections and push only dirty sections over IPC, cutting renderer IPC structured-clone time by **85.7%** and IPC bytes by **93.5%** (27.96 MiB → 1.81 MiB over 50 pushes). Updated mobile clients can negotiate optional `snapshot-patch-v1` WebSocket frames (**91.3% fewer WS bytes**), while legacy iOS/Android clients continue receiving byte-identical full snapshots.
- **Workspace Canvas & collaboration room caching** (#131): cached per-message artifact extraction and room task/mention derivation. In 5 interleaved A/B rounds across 200 streaming deltas, real Chromium `WorkspaceCanvas` rendering dropped from 2744 ms to 71 ms (**38.6x faster**) and collaboration room task derivation dropped from 246.9 ms to 21.4 ms (**11.5x faster**).

### Fixed

- **Refresh bot history on selection, focus, and visible polling** (#129, Issue #126): opening or selecting a bot, switching accounts, leaving an embedded web session, or refocusing the window now pulls the latest platform messages across platforms without needing to send first, deduplicated and skipping healthy live streams.
- **Prevent failed or hung turns from stalling collaboration rooms** (#130, Issue #128): bounded prep, turn, and predecessor waits, visible coordinator failure notices, accurate member failure attribution, superseded-task cleanup, and a **Retry round** button keep rooms moving when a turn fails or hangs.
- **Dot image attachments in native DMs** (#123): images are registered in the destination room before sending, and uploads to recognized Azure Blob hosts send the required `x-ms-blob-type: BlockBlob` header without leaking `Authorization` headers.
- **Grok client header & upload alignment** (#101, #108): dropped fabricated headers, scoped `x-cursor-timezone` to message sends for valid non-UTC zones, aligned attachment upload mode/refusal enums, and aborted uploads on cancel, timeout, or failure.

## [0.20.0] - 2026-12-09

### Added

- **Mobile collaboration rooms on iOS & Android** (#112): continue desktop collaboration rooms from the LAN-paired iOS and Android companions over the existing Mobile Sync bridge. Both apps gain a **Rooms** tab with room cards showing live speaker/turn and task progress, plus a room chat view with a goal/task strip, tappable member chips, `@mention` autocomplete, and a stop-round button.
- **Grok agent avatar fields** (#103): parse `avatar_url` and `avatar_version` from Grok Bot agent profiles.

### Performance

- **Per-bot sharded workspace persistence** (#120): workspace history is now stored in per-bot `localStorage` shards and each debounced flush writes only dirty shards, skipping the manifest envelope when unchanged. In 5 interleaved A/B rounds in Electron/Chromium (`scripts/bench/client-bench.mjs`, 15 bots × 400 messages across 50 streaming flushes), median save time dropped from 583.60 ms to 8.30 ms (**70.3x faster**, -98.6%) and bytes written dropped from 211.56 MiB to 14.20 MiB (**93.3% less I/O**), with rehydration 1.46x faster (5.70 ms → 3.90 ms).
- **O(n) protocol stream framing & batched Grok hydration** (#118): replaced quadratic buffer rescans in Muse Noise NDJSON, Antigravity jspb-JSON, and Hark, Dot, and DS Bot SSE readers with incremental line/SSE splitters and a token-sliced jspb parser. Grok transcript hydration now fetches omitted bodies concurrently, resolves page media in one batched RPC, and seeds the watch cursor from the fetched page, cutting RPCs for a 60-entry page from 22 to 8 (2.59x faster at 2 ms RTT). In 5 interleaved A/B rounds, a 12 MiB Muse snapshot dropped from 599.78 ms to 7.73 ms (**77.6x faster**), a 4 MiB Antigravity jspb stream dropped from 113.55 ms to 14.85 ms (**7.6x faster**), and 4 MiB Hark SSE dropped from 59.26 ms to 15.80 ms (**3.8x faster**).
- **Renderer streaming Markdown, transcript rows, and sidebar previews** (#116): incremental Markdown block segmentation resumes from the last completed block with a two-generation cache and memoized completed blocks; memoized transcript rows re-render only the active streaming bubble; sidebar previews reuse a shared `Intl.DateTimeFormat` and bounded whitespace collapsing; store updates use tail-first lookups and cached JSON serialization. In 5 interleaved A/B rounds, real Chromium `MessageList` rendering (500 messages, 200 deltas) dropped from 54.00 ms to 15.20 ms (**3.55x faster**), and Node Markdown block segmentation dropped from 14.67 ms to 2.52 ms (**5.82x faster**).
- **Native Grok frame decoding & cached proxy config reads** (#111): Grok Connect frames are now base64-decoded natively, and per-account proxy URLs are cached instead of re-reading the encrypted store on every lookup. In 5 interleaved A/B rounds, 300 Grok streaming frames decoded **10.2x faster** (83.77 ms → 8.20 ms) and 1,000 proxy lookups across 100 accounts ran **14.1x faster** (76.60 ms → 5.45 ms).
- **Grok single-watch reply waits, shared attachment cache & concurrent uploads** (#117): reply waiters tap frames directly from the existing account-level `WatchGrokBotTranscripts` stream instead of opening a duplicate single-agent stream and 4s history poller; `downloadAttachment` reuses the shared presigned-read cache; multipart uploads run up to 3 parts concurrently; Muse approval polling backs off on errors and relaxes when live stream events keep approvals fresh.
- **Dot WebSocket-aware adaptive polling** (#119): while the Dot Celsius realtime WebSocket is live, fallback room history polling stretches from 1.8s to 8s (~4.4x fewer requests) while keeping prompt settle checks on pushed events, and redundant App-Server WebSocket busy probes are skipped when recent WS activity already confirms the turn is running.

### Fixed

- **Antigravity repeated HTTP 401 during macOS login & verification** (#114): `SAPISIDHASH` now signs cookies with RPC-origin (`aicode.clients6.google.com`) precedence so the signature matches the transmitted cookie jar; session probing falls back across multi-account `authuser` indices on 401/403; `SAPISIDHASH` timestamps compensate for local clock skew using Google's `Date` header; JSPB gRPC error envelopes inside HTTP 200 responses are detected instead of being misread as profiles; DevTools "Copy Request Headers" paste import keeps multi-line headers; macOS Client Hints report the real `process.getSystemVersion()`; and redacted `[antigravity-auth]` diagnostics are written to `~/Library/Logs/BotArk/antigravity-auth.log` without logging secrets.
- **Grok & Hark stream lifecycle hardening** (#113): the persistent Grok watch refreshes rejected tokens once on HTTP 401, honors `Retry-After` and `RetryInfo.retryDelay` rate-limit backoff, recovers monotonically from `cursor_too_old` without full transcript replays, prunes per-agent cursors on `access_denied`, cleans up cleared generations in the UI via `message_deleted`, and applies incremental `roster_changed` payloads without a redundant `ListGrokBotAgents` round-trip. Hark sync now advances cursors on frame-less polls, backs off on transient errors, and stops immediately on 401.
- **Dot retry loops, native turn errors & Gemini stall timeouts** (#115): Dot background Celsius WS and room polling stop on 401 (instead of looping on expired tokens) and back off exponentially on transient errors; Dot native App-Server turns now surface `turn/failed` and non-retried errors instead of returning empty replies or hanging for 120s; Gemini streams now enforce a 45s connect/headers timeout and 90s per-chunk SSE idle timeout inside the 10-minute budget.
- **Dot & Gemini post-acceptance no-reply classification** (#119): errors and cancellations after a turn has been accepted are now classified as `no-reply` so collaboration rooms do not misclassify accepted turns as unsent and double-send.
- **Dependency updates** (#93, #95, #96, #97): updated `undici` to 8.14.1, `ws` to 8.23.1, `lucide-react` to 1.83.0, and `vitest` to 5.1.2.

## [0.19.0] - 2026-12-07

### Added

- **Unified Workspace Canvas** (#100): a visual home base (`⇧⌘W` / `Ctrl+Shift+W`, sidebar **Workspace** entry, or Command Palette) that brings every agent and room into one view. **Overview** combines a quick-brief composer (send to any bot or room), a ranked **Needs you** queue (pending platform approvals with inline Allow/Deny, failed or unanswered turns, room errors, unread replies, and latest `[FINAL]` deliverables), live **Working now** cards with turn progress and Stop controls, and an account health card with one-click reconnect. **Artifacts** is a searchable, filterable card gallery of documents, final deliverables, code blocks, HTML pages, images, and files produced across direct chats and rooms, each linking back to its exact source message.
- **Room Goal & Task strip and live member status** (#100): collaboration rooms show a collapsible goal bar above the transcript with a live task checklist derived from the room transcript (`@mentions`, `[HANDOFF]`, coordinator delegation and return, failures, and `[FINAL]` completion). Clicking a task jumps to its message. The room inspector's member list now shows each member's live task state and a Coordinator badge.

### Fixed

- **Windows `~/.claude.json` MCP config discovery** (#98): `detectConfigs` now matches project keys written by newer Claude Code versions with forward slashes (`C:/Users/me/app`) as well as legacy backslashes, case differences, and trailing separators on Windows, while keeping exact case-sensitive matching on macOS and Linux.

## [0.18.0] - 2026-11-30

### Added

- **Portable packages and portable data directory** (#87): added a Windows `portable` target (`BotArk-Portable-<version>-x64.exe`) alongside the NSIS installer. Startup resolves the data directory in order of `--user-data-dir=<path>`, `PORTABLE_EXECUTABLE_DIR`, or a sibling `BotArkData` folder / `.botark-portable` marker (next to the executable on Windows/Linux, or next to `BotArk.app` on macOS). Portable mode skips the legacy `BotHub` migration, creates missing directories, and falls back to the default `userData` with a warning when the location is read-only.

### Changed

- **Smaller production bundles and on-demand inspector**: enabled `build.minify` for Electron main, preload, and renderer (`electron-vite` defaults to unminified output), cutting total JS from 5.06 MB to 2.65 MB. Lazy-loaded the right-side `InfoPanel` and its platform inspectors on first open, reducing the renderer entry chunk from 2,048.81 kB to 729.07 kB.
- **Incremental Markdown streaming**: `MarkdownText` caches completed blocks separated by blank lines outside fenced code blocks in a bounded, locale- and handler-aware cache, so streaming appends only re-parse the trailing block instead of the full reply on every chunk. Stabilized `MessageBubble` link callbacks so memoized bubbles skip re-parsing and subtree reconciliation across unrelated renders. In 5 interleaved A/B pairs (`node scripts/bench/compare.mjs`), parser-only time for 80 incremental renders of a 30-section report dropped from 8.73 ms to 3.67 ms (-58.0%), and 40 full re-renders dropped from 26.20 ms to 20.78 ms (-20.7%).
- **Debounced collaboration room persistence**: room updates use the 350 ms debounced, lazy-serialized storage path already used by direct chats, flush on `pagehide`, and cancel queued writes when clearing saved data.

### Fixed

- **Grok Connect stream framing and memory bounds**: `WatchGrokBotTranscripts` rejects frame headers above 4 MiB immediately and reassembles fragmented frames with one copy per completed frame instead of concatenating the buffer on every read. In interleaved A/B sampling, median decode time for a 2 MiB frame delivered in 1 KiB chunks dropped from 110.84 ms to 26.91 ms (-75.7%).
- **Grok background watch cursor growth**: removed roster agents and conversations now drop their stale cursors without dropping incremental watch registrations from sending messages, listing agents, or reading transcripts, and standalone session pins keep only the latest viewed session per agent.
- **DS Bot duplicate relay connections**: concurrent relay connects share one in-flight connection, preventing leaked WebSockets and duplicated stream deltas across `ensureRelayClient` and connection probes.
- **MCP slow tool discovery**: the connect timeout is cleared as soon as the transport connects, so servers that connect quickly but take longer to finish paginated `tools/list` are no longer torn down prematurely.
- **Non-blocking macOS signature check**: replaced the synchronous `spawnSync` `codesign` probe (up to 3.5 s on the main thread) with a single-flight async `spawn` shared by the security vault status and auto-updater.

## [0.17.1] - 2026-11-28

### Changed

- Expanded English and Simplified Chinese across the desktop workspace and iOS companion ([PR 88](https://github.com/qybaihe/botark/pull/88)). New desktop profiles use the first supported system language; existing profiles keep their saved preference. Native account dialogs and the macOS Settings menu follow the app language.
- Open Settings on macOS from the BotArk menu or with `⌘,`. An active modal keeps focus, so opening Settings cannot silently discard an in-progress dialog. On iOS, the built-in standalone group follows the current language without renaming custom groups.
- Clarified browser sign-in handoffs and local MCP consent in English, including which program, arguments and working directory are being approved. Known delivery and IPC errors are translated at display time; conversation text, provider messages outside the catalog, and stored protocol values are left alone.
- Switching languages no longer reloads the desktop workspace or clears an unsaved group name. Both languages now explain that live mobile sync uses HTTP and should only be used on a trusted network.

## [0.17.0] - 2026-11-27

### Added

- **Native Google Gemini platform adapter** (#86, closes #72): full desktop integration for Google AI Studio API keys (with custom Base URL and per-account proxy support, encrypted vault storage, and isolated `gemini.google.com` WebSession), SSE streaming chat with signed `thoughtSignature` preservation and thought summaries, Google Search grounding citations & sandboxed search cards, multimodal image/PDF/audio/text attachments, dynamic model discovery & switching, per-turn token usage metadata, local SQLite (`0o600`) multi-session history, and independent Cancellation in Collaboration Rooms.
- **Reusable Slash Prompt Templates & Prompt Library** (#85): type `/` or click the toolbar slash button in either direct chats or Collaboration Rooms to fuzzy-search and insert prompt templates at the caret with `{{date}}`, `{{bot}}`, `{{clipboard}}`, and `{{cursor}}` expansion, IME & `@mention` priority handling, 6 editable Chinese starter templates, pinning, usage-based ranking, and JSON import/export via a lazy-loaded library dialog (`⌘K` or General Settings).
- **In-Conversation Find (`⌘F`), Collaboration Room Search (`⌘K`) & Multi-Format Local Export** (#84): added `⌘F`/`Ctrl+F` find bar with match counter, keyboard stepping, transient row highlight, and automatic older-window expansion across direct chats and Collaboration Rooms; extended `⌘K` Command Palette to search room posts by text or sender with direct jump-to-message; added scoped Markdown (`.md`) and sanitized JSON (`.json`, stripping inline binary/base64 payloads) exports alongside standalone HTML in `ShareConversationDialog` and room header menus.

## [0.16.1] - 2026-11-27

### Fixed

- **Muse `session.start` & `{ method, params }` envelope compatibility** (#83, fixes #81): sent `{ method: '/api/session/start', params: {} }` when creating new Muse conversations and added automatic `requiresParamsEnvelope` self-healing & caching in `MuseNativeGateway` for daemon endpoints requiring `{ method, params }`.
- **Muse quota discovery & fallback UX** (#83, fixes #82): prioritized `/` over `/settings` for `fetchSubscriptionAction`, prevented `403` on stale hashes from aborting rediscovery, added minified Turbopack `(0,e.createServerReference)(...)` + nested lazy chunk scanning and inline RSC flight fallback, synced quota IPC event errors, and added a quick 「前往 Muse 查看」 link when usage is unavailable.
- **Consecutive send error bar layout & IPC error cleanup** (#83, fixes #82): replaced fixed `h-5` with `min-h-5 flex-wrap` and `shrink-0 whitespace-nowrap` action controls on `MessageBubble` so long errors never crush buttons or overlap subsequent bubbles; stripped Electron `Error invoking remote method` prefixes and mapped `Muse turn superseded` to concise Chinese copy.
- **Collaboration room delivery vs. silence distinction** (#80): separated delivered-but-silent turns from undelivered failures so users avoid accidental duplicate resends.
- **Hark connect card OAuth links** (#79): opened the provider authorization link (with connected-accounts fallback) instead of posting literal `Connect <provider>` into chat.
- **PDF preview rendering** (#78): allowed `frame-src 'self' blob:` in CSP and enabled the built-in PDF viewer (`plugins: true`) so PDF previews render instead of showing a blank frame.

## [0.16.0] - 2026-11-26

### Added

- **Native DS Bot (`Fei-Craft/DS-Bot`) platform adapter** (#75, #73): full multi-protocol support covering Noise_IK encrypted Relay, DSH Web/Docker HTTP+SSE, and MCP HTTP (local & remote), with automatic team roster & group chat sync, streaming chat, multimodal attachments, interactive tool approvals, `ask_user` prompt cards, `MEMORY.md` editor, scheduled tasks, and token usage tracking.
- **Proxy availability & latency testing** (#77): real end-to-end proxy probing through BotArk's `proxyFetch` transport (HTTP, HTTPS TLS ALPN, SOCKS5/5H, authenticated proxies, and direct mode) with latency (`ms`), exit region/IP lookup, per-account draft testing in Inspector, concurrent batch pool testing (`全部测速`), and one-click failed-proxy cleanup (`移除失效`).
- **Hardened Hark Workspace Portal** (#74): scoped workspace portal bridge for Hark collaboration room members using cloudflared HTTPS tunnels with strict path containment and access guards.
- **Cue embedded WebSession & persistent background watch** (#76): enabled one-click isolated `cue.im` WebSession view in chat/inspector and warm Socket.IO background watching for scheduled tasks and cross-device replies.

### Fixed

- **Cue adapter hardening** (#76): wired end-to-end `stopRun` cancellation across chat and Collaboration Rooms (`platformCancel.ts`, `CueAdapter`, native Socket.IO, and Manus OpenAPI v2 `task.stop`), replaced the fixed 120s timeout with an activity-refreshed inactivity deadline (up to 10 min), prevented premature WebSocket close on idle settle, forwarded image/file attachments via `file.upload` (+ presigned `PUT`) instead of silently dropping them, extracted tool calls & rich media across streaming and history sync (with allowlisted `downloadMedia` proxy), implemented OpenAPI v2 paginated `getHistory` and live polling progress, enforced live credential verification on UI import, propagated real `401/403` errors on `health`/`listAgents` with same-identity partition cookie recapture, and added Cue to `OnboardingGuide`.

### Changed

- Updated Electron to `45.4.1`, `https-proxy-agent` to `9.1.0`, `tailwindcss` / `@tailwindcss/vite` to `4.3.5`, and `vitest` to `5.1.1`.

## [0.15.1] - 2026-11-25

### Added

- Antigravity universal credential paste import (Cookie header, Bash / Windows cURL, and Cookie-Editor JSON) with verification and rollback on failure.
- Incremental 80-message windowing in long chats with scroll preservation and automatic search expansion.
- Collaboration room search in Command Palette (`⌘K`) with pinned rooms prioritized first.

### Fixed

- Hardened Google OAuth desktop browser fingerprinting across Windows, macOS, and Linux (`window.chrome`, PDF plugins/MIME types, full high-entropy `Sec-CH-UA-*` / `userAgentData`, native `Function.prototype.toString` masking, synchronous iframe realm patching, and Firefox compatibility fingerprint with stale rejection cookie cleanup) to resolve Antigravity Windows login blocks and recognition (#63).
- Persisted verified Antigravity Google `authuser` indices across restarts and kept compatibility mode intact during sign-in polling.
- Used plain-language collaboration room framing for Hark members and allowed `blob:`/`data:` media playback in renderer CSP.

### Changed

- Refactored major monoliths (`SettingsView`, `muse-native/chat`, `MessageBubble`, `dotClient`, `RoomView`, `botStore`), deduplicated inspector parsers into shared helpers, removed unused `AddAccountsDialog`, and code-split non-startup panels into `React.lazy` chunks (−15.6% initial web JS).

## [0.15.0] - 2026-11-24

### Added

- Pin group chats and administrator dispatch rooms to the top of the sidebar.
- Preview Muse browser activity inline in native chat.

### Fixed

- Room handoffs resolve full `@mentions`, survive member renames, and recover when a direct request is mislabeled `[FINAL]`. Bots can also hand off explicitly by ID, and queued members receive the original assigning message.
- Slack replies stay in their original thread, and workspace tool arguments stay local.
- Reduced background work from inspector polling, workspace saves, and idle mobile sync. Hardened account proxy routing and vault writes.

## [0.14.1] - 2026-11-23

### Fixed

- Kept selected workspace excerpts separate from room routing and delivered them to late participants.
- Recovered interrupted handoffs and isolated Hermes sessions across Slack threads.

## [0.14.0] - 2026-11-23

### Added

- Native administrator dispatch with revocable permissions, delegation to room members, and review of their replies.
- Scoped Hark browser previews with refresh in native conversations.
- MCP setup for connecting authorized DS Bot teams to native rooms.

### Fixed

- Discarded pending turns when a room member changes account or agent.

## [0.13.2] - 2026-11-23

### Fixed

- Corrected Muse `session.start` requests and recovered stale gateway routes after HTTP 404 or 400 responses.
- Let room turns fall back to session creation during chat when the Muse session endpoint fails.

## [0.13.1] - 2026-11-23

### Fixed

- Parsed Muse Sentinel approval snapshots and scopes correctly and recovered subscriptions interrupted mid-reply.

## [0.13.0] - 2026-11-23

### Added

- Native Cue streaming chat, agent discovery, full history sync, and an inspector for credits, files, scheduled tasks, skills, and cloud computers.
- Drag and drop bots into and between rooms, and configure workspace MCP tools from the room.
- Recognized Cue bots in iOS and Android workspace sync.

### Fixed

- Improved Cue sign-in and macOS `cuedev://` handoff, Google OAuth popups, and Windows startup.
- Kept Hark projects in sync across windows and restored automatic conversation titles.

## [0.12.1] - 2026-11-22

### Added

- Photo and video attachments in the mobile sync apps, with fullscreen image previews and native video playback.
- Hermes model presets and a persistent custom model ID.

### Fixed

- Migrated Muse session calls to `/api/session/*` and repaired avatar, persona, memory, and quota sync.
- Added HTTPS and authenticated proxy support, and improved Google OAuth in embedded login windows.

## [0.12.0] - 2026-11-22

### Added

- Sand desktop redesign with updated room controls, a room inspector, and a workspace MCP panel.
- Quote replies across six platforms, HTML and Markdown conversation sharing, and in-app Cloud Browser, Cloud Computer, and Credential Vault views.

### Changed

- Reduced desktop memory use by starting native Muse sessions without a WebView and suspending idle embedded views.

## [0.11.1] - 2026-11-22

### Fixed

- Native rooms run independently of the optional Slack bridge.

## [0.11.0] - 2026-11-22

### Added

- Native collaboration rooms with bounded mention-based turns, scoped workspaces, and approval-based local MCP tools.
- Optional Slack Socket Mode bridge for routing channels and threads into rooms.
- Hark project selection and conversation-scoped history, with live subscriptions between sends.

### Fixed

- Reconciled queued mobile messages with desktop acknowledgments and kept reconnect and export snapshots current.
- Kept Hermes approvals and activity with the current run and waited for gateway acceptance before acknowledging a send.

## [0.10.1] - 2026-11-21

### Added

- Standalone iOS and Android bot sessions with a platform picker and isolated sign-ins.
- Expanded image, video, and audio attachments across Hark, Dot, Grok, Hermes, and Muse, and polished PDF previews and the image lightbox.

### Fixed

- Assembled and previewed Muse-generated images reliably and kept old history from appearing beneath new replies.

## [0.10.0] - 2026-11-20

### Added

- Google Antigravity Cloud Agents with native chat and a dedicated inspector.

### Changed

- Refreshed the mobile interface and improved Muse sign-in and Google SSO popups.

## [0.9.0] - 2026-11-19

### Added

- Native Jetpack Compose Android companion with QR pairing, live desktop sync, and direct Hermes access.

### Changed

- Updated the native Android and iOS companion interfaces.

## [0.8.0] - 2026-11-19

### Added

- Native SwiftUI iOS companion with direct QR pairing to BotArk Desktop, live chat and approvals, and encrypted offline export for direct Hermes access.

## [0.7.0] - 2026-11-19

### Added

- Nous Research Hermes Agent integration for local and remote servers, with streaming chat, tool approvals, persistent sessions, scheduled jobs, and skills.
- Public BotArk website on GitHub Pages.

### Fixed

- Restored Hark session and artifact handling.

## [0.6.0] - 2026-11-18

### Changed
- **Rebranded to BotArk**: Official project, repository (`qybaihe/botark`), macOS signed & notarized `.dmg`/`.zip`, and Windows NSIS installer renamed to **BotArk** — with automatic local `userData` migration so existing accounts and sessions carry over seamlessly.
- **Flagship Documentation Overhaul**: Upgraded all 16 localized READMEs with visual Bento workflow galleries, inline platform icons, streamlined quick-start guides, and updated `1280×640` social preview cards.

## [0.5.1] - 2026-11-17

### Changed
- **Redesigned Flagship 3D App Icon ("The Living Nexus")**: Brand-new macOS continuous-curvature squircle `.icns` (10-layer Retina iconset) and Windows `1024×1024` installer icon crafted with dark anodized titanium, four refractive dichroic glass petals, and a sculpted 3D ceramic Bot core.
- **Refreshed Brand Assets & Documentation**: Updated README brand emblem, `1280×640` GitHub social preview card, 16-language README guides, and repository community health templates.

## [0.5.0] - 2026-11-16

### Added
- **Official Apple Developer ID Signed & Notarized macOS Builds**: Both `arm64` (Apple Silicon) and `x64` (Intel) `.dmg` & `.zip` installers open directly without Gatekeeper warnings and support 1-click in-app updates.
- **Grok Bot 1-Account → Multi-Bot Sidebar Sync**: Signing into or importing a single Grok Bot account automatically populates every agent and group room under that account as an individual Bot in the left sidebar. Create new bots on an existing account without re-authenticating.
- **Zero-Bounce Grok Sign-In & Universal Credential Import**: Keeps OAuth popups (Google, X, Apple, GitHub) inside the login partition, blocks external deep-link app hijacking, honors OS system proxies (e.g. Clash / Surge), supports **1-click default browser authorization**, and imports Access Tokens, Cookies, JSON, or API Keys directly.
- **Tailored Right-Side Workbench (`⌘I`)**: Product-specific panels for **Grok Bot**, **ChatGPT Dot**, **Meta Muse**, and **Hark** covering sessions, subagent tasks, memories, skills, schedules, cloud sandboxes, and file libraries.
- **Full-Screen Interactive Quick Guide**: Step-by-step visual walkthrough of the three-column layout, account import entry points, and right-side workbench.

## [0.4.0] - 2026-11-09

### Added
- Multi-platform workspace uniting **Meta Muse**, **Grok Bot**, **Hark**, and **ChatGPT Dot** in one Electron + React desktop client.
- Per-account isolated partitions, Keychain-encrypted token storage, and 1-to-1 HTTP / SOCKS5 proxy pool routing.
- Streaming chat with tool-call traces, interactive approvals, document canvas, and animated `GrokBotMark` avatars.
