# Dispatch MCP Connector: Cloudflare Tunnel & Cloudflare Access

BotArk's **Cross-platform dispatch (MCP connector)** lets ChatGPT / Dot (or any MCP client that sends a Bearer token) delegate single tasks to your allowlisted Grok Bot agents.

You can publish the connector in three ways (Settings → Cross-platform dispatch → **Public tunnel & Cloudflare Access**):

| Mode | Endpoint | Best for |
| :--- | :--- | :--- |
| **Off** | Loopback only (`http://127.0.0.1:<port>/mcp`) | Local MCP clients / reverse proxies on the same machine. Switching to **Off** immediately kills any running tunnel. |
| **Quick tunnel** | `https://<random>.trycloudflare.com/mcp` | Zero-setup temporary testing. New URL on every start; auto-closes after 15 minutes of inactivity. |
| **Named domain** | `https://mcp.example.com/mcp` (your domain) | Stable MCP URL for ChatGPT / Dot custom connectors, with optional **Cloudflare Access (Zero Trust)** origin verification. |

Named tunnels are **off by default** and only start when you explicitly click **Enable connector** (and approve the desktop confirmation). BotArk stops and kills `cloudflared` immediately when you click **Stop connector**, switch tunnel mode to **Off**, purge/sign out an allowlisted Grok account, or quit BotArk.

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
