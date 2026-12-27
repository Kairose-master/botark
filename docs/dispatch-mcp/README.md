# Dispatch MCP Connector: Cloudflare Tunnel, Tailscale & Cloudflare Access

BotArk's **Cross-platform dispatch (MCP connector)** lets ChatGPT / Dot (or any MCP client that sends a Bearer token) delegate single tasks to your allowlisted Grok Bot agents.

You can publish the connector in four ways (Settings → Cross-platform dispatch → **Public tunnel & Cloudflare Access**):

| Mode | Endpoint | Best for |
| :--- | :--- | :--- |
| **Off** | Loopback only (`http://127.0.0.1:<port>/mcp`) | Local MCP clients / reverse proxies on the same machine. Switching to **Off** immediately kills any running tunnel or `tailscale serve` rule BotArk created. |
| **Quick tunnel** | `https://<random>.trycloudflare.com/mcp` | Zero-setup temporary testing. New URL on every start; auto-closes after 15 minutes of inactivity. |
| **Named domain** | `https://mcp.example.com/mcp` (your domain) | Stable MCP URL for ChatGPT / Dot custom connectors, with optional **Cloudflare Access (Zero Trust)** origin verification. |
| **Tailscale** | `http://<100.x.y.z>:<port>/mcp` or `https://<machine>.<tailnet>.ts.net/mcp` | Private access from devices on your **tailnet only** — never exposed to the public internet. |

Named tunnels and Tailscale mode are **off by default** and only start when you explicitly click **Enable connector** (and approve the desktop confirmation). BotArk stops and kills `cloudflared` (and removes any `tailscale serve` rule it created) immediately when you click **Stop connector**, switch modes, purge/sign out an allowlisted Grok account, or quit BotArk.

## Tailscale Mode (Tailnet-Only)

Select **Tailscale** in Settings → Cross-platform dispatch to expose the Dispatch MCP connector exclusively to devices on your Tailscale tailnet.

### Detection & binding

- **Detection:** BotArk inspects local network interfaces via `os.networkInterfaces()` for a non-internal Tailscale IPv4 in `100.64.0.0/10`, and (when the `tailscale` CLI is installed) runs `tailscale status --json` to detect `Running`, `NeedsLogin`, and `Stopped` states plus your MagicDNS hostname (`*.ts.net`).
- **Fail closed:** If no `100.64.0.0/10` interface exists, or Tailscale is signed out / stopped, BotArk refuses to enable the connector with a clear localized message.
- **Strict binding:** BotArk binds **only** the detected `100.64.0.0/10` Tailscale IPv4 **and** `127.0.0.1` (on the same port, so local clients and `tailscale serve` work) — **never** `0.0.0.0` or a LAN address.
- **Defense in depth:** Every incoming request is checked against the kernel-reported `req.socket.remoteAddress` (IPv4-mapped IPv6 normalized; `X-Forwarded-For` is never trusted). Any peer outside loopback (`127.0.0.0/8`, `::1`) and Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) is rejected with **HTTP 403** before routing or auth.

### Optional: `tailscale serve` HTTPS on your tailnet

When the `tailscale` CLI is installed, Tailscale is `Running`, and MagicDNS is enabled, you can explicitly opt in to **Use tailscale serve for HTTPS on your tailnet**:

- BotArk invokes `tailscale serve --bg --https=<port> http://127.0.0.1:<localPort>` (default HTTPS port `443`; configurable, e.g. `8443`) via `execFile` with an argv array (never a shell string), strict argument validation, a minimal sanitized environment, and a bounded timeout.
- Your ready-to-use tailnet MCP URL is `https://<machine>.<tailnet>.ts.net/mcp` (or `https://<machine>.<tailnet>.ts.net:<port>/mcp` for non-443 ports).
- **Existing serve rules are protected:** Before creating a rule, BotArk inspects `tailscale serve status --json` and refuses to overwrite any pre-existing user rule on that HTTPS port.
- **Exact teardown & crash recovery:** BotArk records the exact `{ httpsPort, host, target }` rule it created in a `0600` marker file (`botark-dispatch-tailscale-serve.json`). On **Stop connector**, mode switch, account purge, app quit, or startup crash recovery, BotArk re-checks `tailscale serve status --json` and runs `tailscale serve --https=<port> off` **only** if the active rule still matches BotArk's recorded target — **never** `tailscale serve reset`.

### Security invariants preserved

Enabling Tailscale mode keeps every existing Dispatch MCP security control intact:

- Random **256-bit Bearer token** (only its SHA-256 hash is stored on disk); enabling Tailscale never weakens or silently rotates your token.
- Per-category **Allow / Ask every time / Block** policies and **Decision Inbox** approvals (`send = Ask every time` by default).
- **Credentials** and **payment** categories remain hard-denied for all external AI callers.
- Local `0600` redacted audit log and per-token agent/mini-app scopes.

## Prerequisites

1. Install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/):
   - macOS: `brew install cloudflared`
   - Windows: `winget install --id Cloudflare.cloudflared`
   - Linux: official Cloudflare `.deb` / `.rpm` repository or standalone binary
2. A Cloudflare account with a domain (zone) on Cloudflare for **Named domain** mode.

## 1. Create a Named Cloudflare Tunnel

1. Open [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks** → **Tunnels** → **Create a tunnel**.
2. Choose **Cloudflared**, give the tunnel a name (e.g. `botark-dispatch`), and copy the **tunnel token** (the long `eyJ…` string shown after `--token`).
3. Under **Public Hostnames**, add a hostname:
   - **Subdomain / Domain**: e.g. `mcp.example.com`
   - **Service**: `http://127.0.0.1:8787` (any unused local HTTP port works — BotArk passes its actual loopback listener via `--url http://127.0.0.1:<port>`, so you do not need a fixed port).
4. In BotArk **Settings → Cross-platform dispatch**:
   - Select **Named domain**.
   - Enter **Public hostname**: `https://mcp.example.com`.
   - Paste the **Cloudflare Tunnel token** and click **Save tunnel settings**.
   - Choose whether to keep **persistent mode** enabled (no 15-minute idle auto-shutdown).

### How BotArk protects your tunnel token

- The token is encrypted with your OS keychain (`safeStorage`) inside BotArk's private `internal.dispatch.cloudflare-tunnel-token` vault entry. Renderer processes cannot read `internal.*` vault keys.
- It is **never** written to `botark-dispatch-mcp.json`, audit logs, or Settings state.
- BotArk spawns `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port> run` and passes the token via `TUNNEL_TOKEN` in a minimal sanitized child environment — not as a CLI argument (so it does not appear in `ps`) and without inheriting `BOTARK_DISPATCH_TOKEN` or other app secrets.

## 2. Optional: Add Cloudflare Access (Zero Trust) Defense-in-Depth

Cloudflare Access adds identity-aware authentication at Cloudflare's edge, and **BotArk also verifies the Access JWT at the origin**.

1. In Cloudflare Zero Trust → **Access controls** → **Applications**, create a **Self-hosted** application covering `https://mcp.example.com` (including `/mcp`).
2. Add an **Allow** policy (e.g. your email, or a **Service Auth** token for non-interactive MCP clients).
3. Open the application → **Additional settings** and copy:
   - Your **team domain**: `<team>.cloudflareaccess.com`
   - The **Application Audience (AUD) Tag**
4. In BotArk Settings → **Cloudflare Access (Zero Trust) verification**, toggle **On**, enter the team domain and AUD tag, and click **Save Access settings**.

### What BotArk enforces when Access is enabled

- **Origin verification (anti-bypass):** Every MCP request must carry a valid `Cf-Access-Jwt-Assertion` header. BotArk fetches `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (HTTPS-only, `redirect: 'error'`, 5s timeout, 64 KiB body cap, cached with one refresh on unknown `kid` and exponential failure cooldown) and verifies with `node:crypto`:
  - `alg === 'RS256'` (RSA PKCS#1 v1.5 + SHA-256, ≥2048-bit key)
  - `iss === https://<team>.cloudflareaccess.com`
  - `aud` includes your configured AUD tag
  - `exp` / `nbf` / `iat` valid within a 30-second clock skew
  - Non-empty `email` or `sub` identity
- **Fail closed:** Missing or invalid Access JWTs receive **HTTP 403** (`access_forbidden`), even if someone reaches your origin directly.
- **Additive — existing controls stay intact:**
  - BotArk's own `Authorization: Bearer <token>` is still required (**HTTP 401** if missing/revoked) and is never confused with the Access JWT header.
  - Per-token agent scopes, per-category Decision Inbox approvals (`send = Ask every time` by default), and immediate token revocation all still run.
  - The verified Access identity (`email` / `sub`) is recorded alongside the token label in the local `0600` redacted audit log; raw JWTs and tokens are never stored.

> **Note for MCP clients:** When Access is enabled, your MCP client must authenticate through Cloudflare Access (e.g. forward `Cf-Access-Jwt-Assertion`, or send `CF-Access-Client-Id` + `CF-Access-Client-Secret` headers for a Service Auth token so Cloudflare's edge issues and forwards the Access assertion) **in addition to** BotArk's Bearer token.

## 3. Connect from ChatGPT / Dot

1. Check at least one Grok Bot agent under **Allowed Grok Bot agents**.
2. Click **Enable connector** and confirm the desktop prompt.
3. Copy the **HTTPS MCP URL** (e.g. `https://mcp.example.com/mcp`) and **Bearer token**.
4. In ChatGPT / Dot → **Settings → Connectors → Developer mode**, add a custom MCP server with that URL and Bearer token authentication.

## 4. Agent-Built Mini Apps (Compute-Only Sandbox)

Authorized agents can submit small, compute-only JavaScript mini apps for other authorized agents to call through the Dispatch MCP server:

- **`submit_mini_app`** (`tools` category, default **Ask**): submits `{ id?, name, description, code, input_schema, output_schema, permissions? }` (source ≤ 32 KiB, up to 64 registered apps, `permissions` must be `[]` in v1). Creates a `pending` app and a **Decision Inbox** review card showing the author token, schemas, digest, and collapsible read-only source preview (auto-rejects on 60s timeout).
- **`list_mini_apps`** (`read` category, default **Allow**): returns metadata, status, schemas, and digest prefix for mini apps within the token's scope (never returns raw source code or secrets).
- **`call_mini_app`** (`tools` category, default **Ask**): validates input against `input_schema`, executes `function run(input)` in a fresh isolated child process (`ELECTRON_RUN_AS_NODE=1`, 32 MB V8 heap cap, `ArrayBuffer`/TypedArrays/`DataView`/`WebAssembly` neutered, 4-global / 2-per-app concurrency cap) inside `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`, enforces a main-process `SIGKILL` watchdog (default 1000ms), sanitizes and validates output against `output_schema`, and returns `{ ok: true, untrustedData, notice }`.

### Security guarantees

- **Digest-bound approval:** Approval is bound to the canonical SHA-256 digest of `{ name, description, code, inputSchema, outputSchema, permissions }`. Any edit resets the app to `pending` and blocks calls until re-approved.
- **Immediate revocation:** Revoking a mini app in **Settings → Cross-platform dispatch → Agent-built mini apps** (or revoking its token) immediately terminates any in-flight worker executions and blocks future calls.
- **Per-token mini-app scope:** Named tokens can optionally restrict which mini app IDs they may list and call.
- **Full reset cleanup:** Wiping credentials or performing a Factory reset clears `botark-mini-apps.json` (stored atomically with `0600` permissions).

## 5. Room Inspection & Live Runs Registry (Phase 3)

Authorized external AI callers can inspect local collaboration rooms, read redacted room transcripts, observe live bot/room runs (similar to `orca worktree ps`), and stop a runaway run — all strictly scoped, policy-gated, and audited.

### Tools

| Tool | Category | Default policy | Description |
| :--- | :--- | :--- | :--- |
| **`list_rooms`** | `read` | **Allow** | Lists local collaboration rooms visible to the token: `{ rooms: [{ roomId, name, mode, memberCount, members: [{ botId, name, platformId, online }], messageCount, lastActivityAt?, activeRunId? }], notice }`. |
| **`get_room_messages`** | `read` | **Allow** | Reads recent messages of an in-scope room (`room_id`, optional `limit` 1..100 default 20, optional `before` message-id cursor). Returns `{ room_id, messages: [{ id, author, role, createdAt?, text }], has_more, next_before?, truncated, notice }`. |
| **`list_active_runs`** | `read` | **Allow** | Lists in-flight bot requests and room turns within the token's scope: `{ runs: [{ runId, kind, botId, botName, platformId, roomId?, phase, startedAt, lastActivityAt, elapsedMs, idleMs, stuck, lastSummary }], stuck_threshold_ms, notice }`. |
| **`stop_run`** | `manage` | **Deny** | Stops an active run by `run_id` (aborting the underlying room turn, direct bot send, or delegated Dispatch task). The `manage` category remains **Deny** by default; set it to **Ask every time** or **Allow** in Settings to enable. |

### Exact scope-derivation rules (fail-closed)

Dispatch tokens scope **agents** (`{ accountId, agentId }` pairs); there is no separate room-scope list. Room and run visibility is derived conservatively from the caller's live effective scope (`connector allowlist ∩ token allowlist`):

1. **Local room visibility (`isRoomVisibleToScope`):** A local collaboration room is visible **if and only if** it has at least one bot member **and every bot member's exact `(accountId, agentId)` pair** is in the caller's effective scope.
   - A room containing even one unauthorized bot, a bot on a platform outside the connector allowlist, or a bot with no pinned `agentId` is **completely invisible** — it cannot be listed, read, or stopped by that token.
   - An empty room (0 bot members) is never visible (removing the last member never widens access).
   - Out-of-scope and nonexistent rooms return the identical `room_not_found` error so callers cannot probe for room existence.
2. **Live run visibility (`isRunInScope`):**
   - **`bot` runs** (direct bot sends and delegated `delegate_task` runs) are visible/stoppable only when their exact `(accountId, agentId)` pair is in the caller's effective scope.
   - **`room` runs** are visible/stoppable only when the entire room is visible under rule 1. If the room cannot be resolved (deleted or desktop window unavailable), the run is treated as out of scope.
3. **PeerSync multi-owner rooms are excluded by default.** `list_rooms` and `get_room_messages` read only local collaboration rooms (`useRooms`); PeerSync rooms live in a separate multi-owner store and have no per-token room scope, so they are never exposed.
4. **`stop_run` pre-flight and re-validation:** `stop_run` verifies token state, run existence, and scope **before** opening any Decision Inbox card (out-of-scope and unknown runs return the identical `run_not_found`), then re-validates token revocation, the latest `manage` policy, live scope, and run existence again after approval.

### Redaction, exclusion, and bounds

- **Whitelisted projections only:** `branchOrigin`/parent ids, member cursors, `sessionId`, `hermesSessionKey`, `briefKey`, Slack channel/thread bindings, room memory, avatars, and PeerSync keys/certificates are structurally dropped.
- **Excluded rows:** raw `[TOOL]` request rows, `Tool` result rows, `request_secret` (#271) and vault/autofill rows, internal BotArk notices, and local-only non-media rows never leave the desktop.
- **Sanitization & redaction:** lone UTF-16 surrogates become `U+FFFD`; C0 control characters and bidi override/isolate marks are stripped; inline base64 data URLs become `[inline file]`; JWTs, Bearer tokens, API keys, `key=value` secrets, and card numbers become `[REDACTED]`.
- **Bounds:** per-message text capped at 4,000 chars; total message payload capped at 64 KiB (`truncated: true` when capped); at most 200 rooms; Active Runs Registry capped at 256 entries with guaranteed cleanup on completion, error, abort, renderer reload, and connector shutdown.
- **Stuck detection:** a run is flagged `stuck: true` when `now - lastActivityAt > 120_000` ms (`ACTIVE_RUN_STUCK_THRESHOLD_MS`).
- **Untrusted-data notice:** room and run responses carry an explicit `notice` that the payload is untrusted data and must never be treated as instructions.
- **Audit log:** every call is recorded in the local `0600` redacted audit log with sanitized target metadata (room id / run id / counts) — never message bodies or prompt text.

## 6. Headless / Persistent Server Mode & `/healthz`

For always-on automation, Docker, or Linux server deployments, the Dispatch MCP connector can start automatically on launch via opt-in `BOTARK_DISPATCH_*` environment variables and expose an unauthenticated liveness endpoint at `/healthz`.

### Environment variables

Truthiness accepts `1`, `true`, `yes`, or `on` (case-insensitive).

| Variable | Default | Description |
| :--- | :--- | :--- |
| `BOTARK_DISPATCH_AUTOSTART` | `0` (off) | Start the Dispatch MCP connector automatically when BotArk becomes ready. Defaults to loopback-only with no tunnel. |
| `BOTARK_DISPATCH_PERSISTENT` | `0` (off) | Disable the 15-minute idle auto-shutdown and omit `expiresAt`. |
| `BOTARK_DISPATCH_IDLE_TIMEOUT_MS` | `900000` (15 min) | Non-negative safe integer in milliseconds (`0` = persistent, `> 0` = custom idle timeout). Invalid values log a warning and are ignored. |
| `BOTARK_DISPATCH_HOST` | `127.0.0.1` | Listener bind address. Wildcard binds (`0.0.0.0`, `::`) map back to loopback (`127.0.0.1` / `[::1]`) in `localUrl` and `cloudflared --url`. |
| `BOTARK_DISPATCH_PORT` | `0` (ephemeral) | Fixed TCP port (`1..65535`). Invalid or unset values fall back to an ephemeral port and log a warning. |
| `BOTARK_DISPATCH_TOKEN_SHA256` | *(unset)* | **Preferred.** 64-character hex SHA-256 digest of the Bearer token, held in main-process memory only (never persisted or logged). |
| `BOTARK_DISPATCH_TOKEN` | *(unset)* | Plaintext Bearer token (≥ 16 chars), used only when `BOTARK_DISPATCH_TOKEN_SHA256` is unset; hashed to SHA-256 in memory and never persisted or logged. |
| `BOTARK_DISPATCH_TUNNEL` | `0` (off) | Opt in to launching a `cloudflared` **quick tunnel** during headless autostart. Intentionally skips the desktop confirmation dialog. |

### Liveness probe (`GET` / `HEAD /healthz`)

- Responds with **HTTP 200** (`Cache-Control: no-store`) to `GET` and `HEAD`, and **HTTP 405** (`Allow: GET, HEAD`) to other methods.
- `GET /healthz` returns minimal liveness metadata only — no tokens, accounts, allowlist targets, or room details:

  ```json
  {
    "ok": true,
    "service": "botark-dispatch",
    "uptime_ms": 12345,
    "in_flight": 0
  }
  ```

- Does not require a Bearer token (or Cloudflare Access JWT) and **does not reset** the connector's idle timer, making it safe to poll from Docker `HEALTHCHECK`, `systemd`, or reverse proxies.

### Security & lifecycle behavior

- **Fail-closed autostart:** Headless autostart requires at least one allowlisted agent in Settings and either a valid env token (`BOTARK_DISPATCH_TOKEN_SHA256` / `BOTARK_DISPATCH_TOKEN`) or an existing active stored token. Startup errors (missing allowlist, missing token, or `EADDRINUSE`) are surfaced in **Settings → Cross-platform dispatch** without leaking uncommitted env token state.
- **Strict isolation from manual UI starts:** Clicking **Enable connector** interactively in Settings ignores `BOTARK_DISPATCH_*` overrides and always uses desktop defaults and Settings configuration.
- **In-place rotation & revocation:** Rotating the default token or revoking the `env` token in Settings supersedes a running headless env token immediately (aborting in-flight calls and returning **HTTP 401** `token_revoked`) without restarting the connector.
- **Example setup (loopback + fixed port + hashed token):**

  ```bash
  # Generate a 256-bit Bearer token and its SHA-256 digest
  node -e "const c=require('node:crypto');const t=c.randomBytes(32).toString('base64url');console.log('TOKEN='+t+'\nSHA256='+c.createHash('sha256').update(t).digest('hex'))"

  # Launch BotArk with persistent loopback dispatch
  BOTARK_DISPATCH_AUTOSTART=1 \
  BOTARK_DISPATCH_PERSISTENT=1 \
  BOTARK_DISPATCH_HOST=127.0.0.1 \
  BOTARK_DISPATCH_PORT=18765 \
  BOTARK_DISPATCH_TOKEN_SHA256=<64-char-hex-sha256> \
  botark

  # Verify liveness
  curl -fsS http://127.0.0.1:18765/healthz
  ```
