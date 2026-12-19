# PeerSync: BotArk-to-BotArk messaging

**Status:** design draft (PR 1 of 4). No runtime code.
**Upstream:** [qybaihe/botark#175](https://github.com/qybaihe/botark/issues/175) and the maintainer note on that issue.

Two BotArk profiles (two people, or two machines) can pair and talk. Each side keeps its own platform logins. A later phase lets each owner dispatch **their own** local bots into a shared room. This draft asks for review before any protocol code lands. Open choices are collected in [Questions for maintainer review](#questions-for-maintainer-review).

```
 Desktop A (one userData profile)                         Desktop B
 ┌──────────────────────────────────────┐
 │ Sidebar / Settings / Peer DM view    │
 │   window.electron.peerSync (preload) │
 │        │ IPC  botark:peer-sync:*     │
 │ src/main/peerSync/                   │
 │   identity + invite + WS transport   │
 │   reuses mobileSyncCrypto AEAD only  │
 │   local bot runs here, on A's logins │
 └──────────────────┬───────────────────┘
                    │  E2EE envelopes
                    │  direct LAN / Tailscale WebSocket
                    │  (optional later: stateless relay)
                    v
                 Desktop B, same protocol, B's logins stay on B
```

Mobile sync stays the same-user phone bridge (`src/main/mobileSync/`). It is not the peer protocol.

## 1. Goals, non-goals, phases

**Goals**

- Pair two profiles with a short-lived invite / QR, explicit accept, and revoke.
- Human-only Peer DM over a direct LAN or Tailscale WebSocket.
- Negotiate capabilities on day one so later rooms and bot dispatch do not fork the handshake.
- Treat every remote peer and remote bot as tainted input. Local MCP tools, files, and credentials stay local.

**Non-goals**

- Replacing mobile sync, or cloning a peer identity onto a phone ([#110](https://github.com/qybaihe/botark/issues/110) is unchanged).
- A BotArk cloud account, a hosted relay, or sharing Grok / Dot / Muse / Hermes / other platform tokens.
- Putting peer chats into local collaboration rooms.
- Korean locale (welcome as its own PR, per the maintainer note).

| PR | Delivers | Ships behavior |
| --- | --- | --- |
| 1 (this doc) | `docs/peer-sync/README.md` | None |
| 2 MVP | `src/main/peerSync/` + `src/shared/peerSync.ts` | Identity, invite/QR, accept/revoke, direct WebSocket, **human-only DM**, capability handshake |
| 3 | Cross-instance rooms | iMessage-style roster; each owner dispatches their own bots |
| 4 (optional) | Self-hosted relay | Forwards opaque ciphertext only |

Guardrails in §7 are part of PR 2, not a follow-up. PR 3 and PR 4 wait until identity and direct transport are reviewed.

## 2. Module boundary

`mobileSync` assumes a **trusted device of the same user**. A successful `POST /api/mobile/v1/pair` mints a bearer token, can return Hermes credentials (`directCredentialsEnc` under `includeDirectCredentials`), and the bearer unlocks the workspace snapshot plus send / room-create. Paired devices live in `mobile-sync-devices.json`. A peer is a **different account**. Sharing those envelopes would hand that peer the same privileges as a paired phone.

Peer code is a sibling, not a mode flag:

| | Mobile sync (exists) | PeerSync (proposed) |
| --- | --- | --- |
| Code | `src/main/mobileSync/`, `src/shared/mobileSync.ts` | `src/main/peerSync/`, `src/shared/peerSync.ts` |
| IPC | `bothub:mobile-sync:*` via `registerMobileSyncIpc()` | `botark:peer-sync:*` via `registerPeerSyncIpc()` next to it in `src/main/index.ts` |
| Store | `mobile-sync-devices.json` | Its own `userData` files, `writeJsonAtomic(..., 0o600)` |
| Listener | port `19472`, `/api/mobile/v1/ws` | Separate port and path |

**Reuse from `src/main/mobileSync/mobileSyncCrypto.ts`:**

- `generateRandomToken` — invite tokens
- `generateAes256KeyBase64Url` / `decodeBase64UrlKey` — ephemeral AES keys
- `encryptAesGcmCombined` / `decryptAesGcmCombined` — envelope encryption (12-byte IV ‖ ciphertext ‖ 16-byte tag). Do not change this layout; mobile clients depend on it
- `sha256Hex` — token hashes at rest, and fingerprint bytes
- `safeEqualText` — compare invite tokens

**Leave inside mobile sync:** `deriveKeyFromPassphrase` (one SHA-256, not a session KDF), `fingerprintFromKey` (8 hex chars / 32 bits — fine for a QR you just scanned, short for a cross-account trust decision), `buildPairingUri` / `botark://pair` (the QR contains the AES key; `parsePairingUri` accepts that host only), device bearers, snapshots, and `directCredentialsEnc`.

There is **no identity keypair** in `mobileSyncCrypto.ts` today. PR 2 adds Ed25519 (sign) + X25519 (agree) with `node:crypto` inside `peerSync` only. Private keys stay in the main process.

LAN and Tailscale address picking already exists as `discoverReachableLanHosts()` and can be called as-is (LAN first, then `100.64.0.0/10`).

## 3. Identity and pairing

One identity per Electron `userData` profile (BotArk has no multi-profile switcher). `peerId` is derived from the Ed25519 public key. The UI shows a human fingerprint from `sha256Hex` of that public key.

1. A starts a listener and shows a short-lived QR. The URI is **not** `botark://pair`, so a phone cannot redeem it at `/api/mobile/v1/pair`. The QR carries public keys, a one-time token, hosts, port, and expiry. It does not carry a private key or an AES key that can decrypt credentials.
2. B scans, connects, and both desktops show the other fingerprint. **Both owners Accept.** Mobile pairing accepts any unexpired token with no second prompt; peer pairing must not.
3. Decline, expiry, or a failed token compare drops the pending invite. The token is single-use, checked with `safeEqualText`, and only its `sha256Hex` is stored (same idea as `tokenHash` on a paired phone).
4. Revoke deletes the peer and its session keys and closes the socket (mobile revoke already uses close code `4001`).

Session keys come from the X25519 handshake plus HKDF (`crypto.hkdfSync`), not from `deriveKeyFromPassphrase`.

## 4. Envelopes and transport

A versioned JSON envelope. Routing fields are visible; the body is `encryptAesGcmCombined` output. That helper has no AAD argument, so the canonical header is repeated inside the plaintext and checked after decrypt. The GCM tag is the MAC. This keeps `mobileSyncCrypto.ts` byte-compatible.

```json
{
  "protocolVersion": 1,
  "envelopeId": "...",
  "type": "dm",
  "senderPeerId": "...",
  "seq": 1,
  "timestamp": 0,
  "ciphertext": "<standard base64 combined AES-GCM>"
}
```

`envelopeId` is the idempotency key (a duplicate is acked once, the way `clientMessageId` is deduped for companion sends). `seq` is per sender, per conversation, and must move forward. Replays are rejected.

PR 2 transport is a direct WebSocket on the `ws` package BotArk already uses, to a host from the invite (LAN or Tailscale). The relay, if built, implements the same send/receive interface and forwards the opaque envelope. It has no accounts, no plaintext, and no BotArk tokens.

## 5. Capability negotiation (day one)

After the handshake, an encrypted `hello` lists capabilities. The usable set is the intersection. Unknown names are ignored. This mirrors mobile sync’s `caps` query / `hello.capabilities` (`snapshot-patch-v1`, `orca-platform-v1`, `room-create-v1`) but the strings and the trust meaning are separate. Mobile caps are not peer caps.

| Name | Meaning | PR 2 |
| --- | --- | --- |
| `dm.v1` | Human text DM | Advertised and enabled |
| `room.v1` | Shared room roster and messages | Parsed, not enabled |
| `bot_dispatch.v1` | Owner may dispatch a local bot | Parsed, not enabled |
| `attachments.v1` | File / media envelopes | Parsed, not enabled |
| `relay.v1` | Willing to dial a relay | Parsed, not enabled |

Advertising a capability does not turn it on. PR 2 enables `dm.v1` only. A `room.v1` message to an MVP build is an unsupported-capability error, not a local room.

## 6. Group rooms (PR 3 design)

Model a shared room like an iMessage group: one transcript, a roster, rename, mute, leave, archive, replies, and delivery/read.

The roster holds paired humans plus bots an owner has **explicitly** dispatched. Each bot runs only on the owner’s machine, through the existing adapters, in a **new** room-scoped session (`freshRoomSession` in `src/renderer/src/rooms/model.ts` — not the bot’s sidebar `activeSessionId`). The prompt is the peer-room transcript. The reply that syncs is text (and, once `attachments.v1` is enabled, artifacts that owner chose to attach). Platform tokens never enter an envelope. The other desktop shows that bot as a remote participant and cannot run it.

Do not store these rooms in the local collaboration store (`botark-collaboration-rooms` via `useRooms` / `createShardedRoomStorage`). Do not dispatch by calling `addMemberToRoom`, `submitBrief`, or the mobile room-create command. Those paths trust the local user and the paired phone.

Proposed roster actions: add a paired human (they must accept), dispatch / recall / remove a **local** bot (owner only), rename (synced), mute and archive (this desktop only), leave (synced). Replies point at `envelopeId`. Local rooms already quote with `RoomReference`; peer replies stay on the envelope id. History from before someone joins is not backfilled.

## 7. Trust, taint, and consent

Remote content is untrusted external input.

- Every inbound peer message is stored as `origin: 'remote_peer' | 'remote_bot'` and `tainted: true`.
- A remote envelope cannot label itself as a local user or a local bot.
- A dispatched bot’s turn sees that tainted transcript and nothing else: no MCP hub tools (`src/main/mcp/hub.ts`, `botark:workspace`), no dispatch connector (`src/main/mcp/dispatchServer.ts`, loopback allowlist, optional Cloudflare tunnel), no `directCredentialsEnc`, no vault secrets.
- IPC that changes pairing or policy uses the same desktop-window check as `registerWorkspaceIpc` (`event.sender` / main frame).

**Humans opt in.** Local bots do not auto-reply to a peer. `src/main/mcp/dispatchServer.ts` confirms a delegated task only when `confirmEachTask` is set; peer auto-reply is the opposite default: off until the owner enables it for that peer and that room. A cross-peer or automated trigger waits on an approval gate, is rate-limited, and can be stopped with one revoke (the peer) or recall (that bot).

## 8. Sidebar, DM, and IPC

Today `src/renderer/src/components/sidebar/Sidebar.tsx` is: Workspace, pinned rooms, `BotList`, `RoomList`, then a footer button that opens Settings on the `mobile-sync` tab. `App.tsx` picks Settings, the workspace canvas, `RoomView` (when `selectedBotId` is a `CollabRoom` or `room-create`), or `ChatArea`.

PR 2 adds:

- A **Peers** block in `Sidebar.tsx` between `BotList` and `RoomList` (and the matching collapsed icon).
- A `peer-sync` settings tab next to `mobile-sync` in the `settingsTab` union (`src/renderer/src/store/botStore.ts`) and `SettingsView.tsx`, with the QR rendered by the existing `qrcode` dependency the way `MobileSyncSettingsPanel` does.
- A pairing dialog with Accept / Decline. Selecting a peer must **not** reuse `selectedBotId`, or the shell will open an empty chat or a local room.
- `PeerSyncBridge` on `BotHubBridge` (`src/shared/bridge.ts`), implemented in `src/preload/index.ts` like `mobileSync`.

PR 3 room controls live in a new inspector beside `RoomInspectorPanel`, not inside it, so dropping a bot on a local room (`useRoomDropTarget` / `addMemberToRoom`) cannot silently dispatch into a peer room.

## 9. Tests

PR 1 has no code. Later PRs follow the current Vitest layout (`mobileSyncServer.test.ts`, `mobileSyncCrypto` covered via the server tests, `src/shared/mobileSync.test.ts`):

- Invite issue, expiry, single-use, accept, decline, revoke, and session-key wipe.
- Capability intersection; unknown names ignored; `dm.v1` only is the MVP default.
- Inbound messages stay `tainted: true`; a peer payload is not written to `botark-collaboration-rooms` and cannot reach snapshot export, `getDirectCredentials`, or `botark:workspace`.
- `parsePairingUri` still rejects peer invite URIs.
- Two in-process listeners exchange a DM over loopback WebSocket.

## Questions for maintainer review

These are the choices PR 2 should not guess.

1. **Identity keys.** Ed25519 + X25519 inside `peerSync`, using `node:crypto`, is the proposal because `mobileSyncCrypto.ts` has no keypair helper. Is a different algorithm required?
2. **Fingerprint.** `fingerprintFromKey` is 32 bits. Peer UI should show a longer `sha256Hex` grouping. Is there a preferred format (hex groups vs words)?
3. **Mutual accept.** Both owners must tap Accept after comparing fingerprints. Is a one-sided accept plus an out-of-band fingerprint check enough?
4. **Invite URI and TTL.** A new scheme (`botark://peer-invite`, not `botark://pair`) so mobile pairing cannot redeem it. Mobile invites last 10 minutes (`PAIR_TTL_MS`). What TTL should a cross-account invite use?
5. **Header binding.** Repeat the header inside the AES-GCM plaintext rather than adding AAD to `encryptAesGcmCombined`. Confirm we should not touch the mobile wire format.
6. **KDF.** Session keys via `hkdfSync`, not `deriveKeyFromPassphrase`. Confirm.
7. **Capabilities vs consent.** Handshake may *mention* `room.v1` / `bot_dispatch.v1` / `attachments.v1` / `relay.v1`, but only `dm.v1` is on until a later PR and a local opt-in. Should PR 2 omit the later names entirely?
8. **Where transcripts live.** Main-process `userData`, not the renderer key `botark-collaboration-rooms`. Confirm.
9. **Group history.** New members do not receive messages from before they joined. Confirm.
10. **Relay (PR 4).** Optional, self-hosted, stateless, ciphertext only. Any hard cap on envelope size, and should BotArk ship a reference relay process or only the transport hook?
11. **Approval UI.** A peer-specific confirm step, default deny, not the Hermes approval list and not `MobileWorkspaceSnapshot.approvals`. Confirm it must stay off the mobile snapshot.
