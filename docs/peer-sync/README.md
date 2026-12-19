# PeerSync: BotArk-to-BotArk messaging

**Status:** PR 3a adds human-only group rooms on the paired Noise sessions. Bot dispatch is still PR 3b. PeerSync stays experimental and off until the owner enables it.
**Upstream:** [qybaihe/botark#175](https://github.com/qybaihe/botark/issues/175) and the maintainer note on that issue.

Two BotArk profiles pair and exchange human DMs. Later, each owner can dispatch **their own** local bots into a shared room. Platform logins never leave the machine that holds them. Review items are in [Questions](#questions-for-maintainer-review); each has a proposed default.

```
 Desktop A (one userData profile)                         Desktop B
 ┌────────────────────────────────────────┐
 │ Sidebar PeerList / Settings / Peer DM  │
 │   preload  bothub:peer-sync:*          │
 │ src/main/peerSync/                     │
 │   idKey in securityVault (safeStorage) │
 │   metadata in userData/peer-sync/      │
 │   Noise_IK_25519_AESGCM_SHA256         │
 │   local bot runs here, on A's logins   │
 └──────────────────┬─────────────────────┘
                    │  direct LAN / Tailscale WebSocket
                    │  (PR 4: optional opaque micro-relay)
                    v
                 Desktop B — B's logins stay on B
```

`src/main/mobileSync/` stays the same-user phone bridge. PeerSync does not call it.

## 1. Goals, non-goals, phases

**Goals.** Short-lived invite/QR, mutual accept, revoke. Human-only DM over a direct socket. A handshake that can ignore unknown future message types. Remote peer and remote bot input stays tainted.

**Non-goals.** Replacing mobile sync or copying a peer identity onto a phone ([#110](https://github.com/qybaihe/botark/issues/110)). A BotArk cloud account or a hosted relay. Sharing Grok, Dot, Muse, Hermes, or any other platform token. Writing peer chats into local collaboration rooms. Korean locale (its own PR).

| PR | Lands | Behavior |
| --- | --- | --- |
| 1 | This doc | None |
| 2a | `src/main/crypto/`, identity, invite, peer store, pairing socket | Noise IK + mutual SAS. No `dm` |
| 2b | envelope, outbox/ack, human DM UI | `dm.v1` only |
| 3a | Group rooms | Roster, fan-out, ordering |
| 3b | Bot dispatch and guardrails | Owner-scoped bots |
| 4 | Optional self-hosted micro-relay | Ciphertext only |

## 2. Module boundary and crypto

Mobile sync treats a paired phone as the same user. `POST /api/mobile/v1/pair` mints a bearer, can return Hermes credentials (`directCredentialsEnc` when `includeDirectCredentials` is on), and that bearer unlocks the workspace snapshot plus send and room-create. Devices sit in `mobile-sync-devices.json`. A peer is a different account. PeerSync does not import the mobile server, its channels, or its snapshot types.

| | Mobile sync (unchanged) | PeerSync |
| --- | --- | --- |
| Code | `src/main/mobileSync/`, `src/shared/mobileSync.ts` | `src/main/peerSync/`, `src/shared/peerSync.ts` |
| IPC | `bothub:mobile-sync:*` | `bothub:peer-sync:*` via `registerPeerSyncIpc()` beside `registerMobileSyncIpc()` in `src/main/index.ts` |
| Secrets | Device token hashes on disk | Private `idKey` in `securityVault` |
| Other state | — | `userData/peer-sync/` |
| Listener | `19472`, `0.0.0.0`, `/api/mobile/v1/ws` | `19552`, loopback plus LAN/Tailscale (never `0.0.0.0`), `/peer/v1` |

**What exists today.** `src/main/muse-native/noise.ts` is a `Noise_XX_25519_AESGCM_SHA256` **initiator only**: exported `CipherState` and `NoiseXXInitiator`, private `SymmetricState`. AES-GCM with AAD, nonce = big-endian u64 at IV bytes 4..11, keys from its HMAC-SHA256 `hkdf2` and `split()`. The prologue is empty (`mixHash` of an empty buffer). Pattern: `-> e` / `<- e, ee, s, es` / `-> s, se`. `gateway.ts` builds `NoiseXXInitiator`; `methodsAndGateway.test.ts` uses `CipherState`. Leave `src/main/dsbot/dsBotNoise.ts` alone: that is `Noise_IK_25519_ChaChaPoly_SHA256` for DS Bot, a different cipher.

**Lift (PR 2a).** `src/main/crypto/noise/` exports `CipherState`, `SymmetricState`, and `HandshakeState` for XX and IK, each as initiator or responder. `src/main/muse-native/noise.ts` re-exports the XX initiator and `CipherState` so Muse’s bytes do not change (empty prologue, XX only).

**PeerSync pattern.** `Noise_IK_25519_AESGCM_SHA256`: `-> e, es, s, ss` / `<- e, ee, se`. The invite already holds the responder’s static public key, so IK is the match. Ephemeral DH gives forward secrecy. The prologue is the UTF-8 label `botark-peersync` followed by the byte `0x01` (Muse keeps the empty prologue). Session keys come from Noise `split()`, not from a hand-rolled X25519 plus `hkdfSync` plus a header copied into the plaintext. After the handshake, `pair.accept` and `pair.revoke` ride inside Noise transport. `hkdfSync` is used only to turn the handshake hash into a 6-digit SAS for the Accept screen (`info = "botark-peer-sas-v1"`, first 4 bytes as uint32 mod 10^6). `peerId` is the first 26 characters of `base32(sha256(idKey.pub))`; the SAS is only the pairing check.

**Primitives.** `src/main/crypto/primitives.ts` holds `randomToken`, `sha256`, `safeEqual`, and base64url. `mobileSyncCrypto.ts` re-exports those helpers. Its existing exports and the CryptoKit combined layout (12-byte IV ‖ ciphertext ‖ 16-byte tag) stay as they are. PeerSync does not call `deriveKeyFromPassphrase` or `fingerprintFromKey` (8 hex chars, 32 bits).

**Keys and files.** One vault entry: `setVaultSecret('internal.peer-sync.idKey', …)`. `securityVault.ts` writes `bothub-vault.json` through Electron `safeStorage` and refuses renderer IPC for `internal.*`. The entry holds an Ed25519 signing seed and an X25519 static seed. If `safeStorage` is unavailable, PeerSync stays off and Settings shows why; nothing falls back to plaintext. On disk, only public peer state:

```
userData/peer-sync/peers.json        peerId, public keys, status, safety number, deny list
userData/peer-sync/invites.json      token hash, expiry, failure count
userData/peer-sync/transcripts/      DM and, later, room messages
userData/peer-sync/outbox.json       PR 2b unacked envelopes
```

Writes use `writeJsonAtomic(..., 0o600)`. Nothing here goes into `botark-collaboration-rooms` or `mobile-sync-devices.json`.

## 3. Pairing, envelopes, transport

1. A binds the listener and shows a QR: `botark://peer-invite` with static public key, signing public key, one-time token, hosts, port, expiry. Not `botark://pair`, so `parsePairingUri` and `/api/mobile/v1/pair` cannot redeem it. No private key and no content-encryption key in the QR.
2. TTL is 10 minutes (`PAIR_TTL_MS`). The token is single-use, checked with `safeEqual`, and only its hash is stored. Five failed token or handshake attempts delete the invite.
3. Noise IK runs. Both desktops show the same 6-digit SAS. **Both owners Accept.** A valid token alone does not create a peer.
4. Revoke deletes the peer row and session keys and closes the socket.

Hosts come from `discoverReachableLanHosts()` (LAN, then Tailscale `100.64.0.0/10`). Bind those addresses only, not `0.0.0.0`, and do not advertise `127.0.0.1` in a real invite. Cap a frame at 64 KiB (Muse already rejects handshake frames above 65535). The socket is the `ws` package already in the app. PR 2b keeps an outbox until ack. The payload `id` is the idempotency key: a duplicate is acked and not appended (same idea as companion `clientMessageId`).

Inside the Noise transport the payload is JSON, not a second AES layer:

```json
{ "v": 1, "id": "…", "type": "dm", "from": "<peerId>", "body": "…" }
```

Pending invite (the raw token stays in memory for the copyable link; only the hash is written to `userData/peer-sync/invites.json`):

| Field | Rule |
| --- | --- |
| `tokenHash` | `sha256` of the token; the raw token is not stored |
| `staticPub`, `signPub` | copied from the QR |
| `expiresAt` | issued-at + 10 minutes |
| `failures` | bad token or failed IK; the invite is deleted at 5 |
| `status` | `pending` until both owners Accept |

**Frames (PR 2b).** One Noise transport message per envelope. Drop the frame before decrypt when it is over 64 KiB. After decrypt, require `v === 1`, an `id`, `type === 'dm'`, and `from` equal to the static key Noise just authenticated. `CipherState` nonces stop replay (the Muse class poisons itself on a bad tag or nonce wrap); `id` stops the outbox from applying twice. The ack is `{ "v": 1, "type": "ack", "id": "<envelopeId>" }`.

| `type` | PR | Who may send |
| --- | --- | --- |
| `dm`, `ack` | 2b | The paired human only |
| `roster`, `room` | 3a | Admin signs `roster`; humans send `room` |
| `bot-cert`, `bot-reply` | 3b | Owner signs both; `bot-reply` cites a live cert |
| `revoke` | 2b | Either peer, then the local row is deleted |

PR 2b handles `dm` and `ack` only. A `roster` or `bot-reply` arriving then is an unknown type: parsed, not stored as a room, not dispatched.

PR 3a advertises **`dm.v1` and `room.v1`**. It does not advertise `bot.v1`, `attachments.v1`, or `relay.v1`. Unknown types are parsed and ignored. Mobile caps (`snapshot-patch-v1`, `orca-platform-v1`, `room-create-v1`) are a different vocabulary.

IPC uses the same shape as `MOBILE_SYNC_CHANNELS`, under `bothub:peer-sync:`. PR 2a registers `get-state`, `set-enabled`, `create-invite`, `accept-invite`, `confirm-sas`, `reject-sas`, `revoke`, and `state-changed`. `send` and `inbound` wait for PR 2b. Mutations use the desktop-window sender check from `registerWorkspaceIpc` and reject webview frames.

**Relay (PR 4 only).** A process with no accounts and no vault. It reads an outer recipient id, forwards the opaque Noise frame (64 KiB cap), and forgets it. It cannot finish IK. Direct sockets stay the default when a LAN or Tailscale address is reachable.

## 4. Group rooms and bot dispatch

Not a `CollabRoom`. Do not call `addMemberToRoom`, `submitBrief`, or mobile room-create. Those trust the local user or the paired phone.

**PR 3a — `RoomRoster`.** Signed by the previous admin’s Ed25519 key (epoch 1 is signed by the named admin and uses `prevHash: null`). A member stores the new epoch only when `epoch` is exactly one higher, `prevHash` equals sha256 of the roster they already hold, and the signature verifies. A second valid signature for the same epoch with a different hash is equivocation and is rejected. Every `room.*` frame also carries the author’s signature over `(roomId, epoch, lamport, from, id, certId?, body)`.

- `roomId`, `epoch`, `prevHash`, `title`
- `members[]`: `peerId`, `role: 'admin' | 'member'`, `joinedEpoch`
- `bots[]`: opaque `botRef`, `ownerPeerId`, `displayName`, `certId` — no account id, no `sessionId`, no `hermesSessionKey`

At most 16 entries across `members` and `bots`. The data plane is the existing 1:1 Noise sessions. `directTo: <peerId>` tells the admin to forward a frame to someone who has not paired with the sender, so joining only requires pairing with the admin. Forwarding does not change the author. Total order is the Lamport tuple `(lamport, from, id)`. The transcript starts at `joinedEpoch`; earlier epochs are not sent. Rename is a roster update. Mute and archive stay on this desktop. Leave is a roster update.

**PR 3b — `BotCert`.** Bots have no key. The owner main process signs the cert and every bot reply with the Ed25519 key derived from `idKey`.

```json
{ "roomId": "…", "botRef": "…", "scopes": ["room.reply"], "exp": 0 }
```

`room.reply` is the only scope. `exp` is at most 30 days. Recall puts that `certId` on the next roster; later replies that cite it are dropped. The run uses `freshRoomSession` in `src/renderer/src/rooms/model.ts`, not the bot’s sidebar `activeSessionId`, and the prompt is that room’s transcript only.

Default summon is the owner. A `remote_peer` or `remote_bot` message does not start a run. If the owner later enables auto-reply for that room, the run still waits on a peer approval card. `dispatchServer.ts` asks `confirmTask` only when `confirmEachTask` is set; PeerSync defaults to off. Limits: hop count, replies per hour, and a byte budget. Stored inbound messages use `origin: 'remote_peer' | 'remote_bot'` and `tainted: true`. The sender cannot clear that flag. The turn cannot touch MCP hub tools (`src/main/mcp/hub.ts`, `botark:workspace`), the dispatch connector (`src/main/mcp/dispatchServer.ts`, loopback allowlist, optional tunnel), `directCredentialsEnc`, vault secrets, or the local filesystem. One revoke drops the peer; one recall drops that bot.

**UI (PR 2b, room controls in PR 3).** `Sidebar.tsx` is Workspace, pinned rooms, `BotList`, `RoomList`, then a footer button that opens Settings on `mobile-sync`. Add a Peers block between `BotList` and `RoomList` (and the collapsed icon). Add settings tab `peer-sync` next to `mobile-sync` in the `settingsTab` union (`botStore.ts`) and in `SettingsView.tsx`. The QR uses the `qrcode` package the way `MobileSyncSettingsPanel` does. `App.tsx` sends `selectedBotId` to `RoomView` or `ChatArea`, so a peer must use its own selection. `PeerSyncBridge` is added on `BotHubBridge` (`src/shared/bridge.ts`) and exposed from `src/preload/index.ts` like `mobileSync`. New files stay out of `mobileSync`:

- `src/main/peerSync/peerSyncIpc.ts` — `registerPeerSyncIpc()`
- `src/renderer/src/services/peerSyncBridge.ts` — renderer subscription, not `mobileSyncBridge.ts`
- `src/renderer/src/components/peer-sync/PeerList.tsx`
- `src/renderer/src/components/peer-sync/PeerPairingDialog.tsx`
- `src/renderer/src/components/peer-sync/PeerDmView.tsx`

PR 3 controls live beside `RoomInspectorPanel`, not inside it, so `useRoomDropTarget` on a local room cannot dispatch a bot into a peer room.

**Invariants** that later PRs should be able to point at in a test:

- A peer socket never receives `directCredentialsEnc`, a workspace snapshot, or a `botark:workspace` tool call.
- `mobileSyncCrypto.ts` test vectors and Muse XX handshake bytes stay unchanged after the crypto move.
- Renderer `VAULT_CHANNELS.getSecret` still throws on `internal.peer-sync.idKey`.
- Peer JSON is never written under the renderer key `botark-collaboration-rooms`.
- An envelope whose `from` does not match the Noise static key is dropped.
- Group text from before `joinedEpoch` is not stored and not forwarded.

**Tests** follow `mobileSyncServer.test.ts` and `src/shared/mobileSync.test.ts`.

- 2a: Muse XX vectors still pass after the re-export; IK initiator and responder finish and `split()` both ways; the same handshake hash always yields the same 6-digit SAS; invite expiry, single-use, and the five-failure drop; the vault key is `internal.*`.
- 2b: two loopback listeners complete a human DM and an ack; a replay and a frame over 64 KiB are dropped; a poisoned `CipherState` closes the socket; `parsePairingUri` still rejects `botark://peer-invite`.
- 3a: roster `prevHash` chain rejects a skipped epoch; a new member gets nothing before `joinedEpoch`; `(lamport, from, id)` is a total order; the 17th participant is rejected.
- 3b: `tainted` stays true even if the sender sends `tainted: false`; a recalled `certId` cannot reply; the run does not write `botark-collaboration-rooms`, the mobile snapshot, or `botark:workspace`.

## Questions for maintainer review

Proposed defaults. Say if any should change before PR 2a.

1. **Identity.** Default: one vault seed `internal.peer-sync.idKey`. X25519 static for Noise IK; Ed25519 for `BotCert` and bot replies, derived from that seed. No per-bot key.
2. **SAS.** Default: 6 digits from `hkdfSync` over the handshake hash. Not `fingerprintFromKey`.
3. **Mutual accept.** Default: both owners Accept after the SAS matches. The invite token is not sufficient.
4. **Invite.** Default: `botark://peer-invite`, 10-minute TTL, single-use, drop after 5 failures.
5. **Header binding.** Default: Noise prologue binds version and header. Do not change `mobileSyncCrypto.ts`, and do not copy the header into the AES-GCM plaintext.
6. **KDF.** Default: Noise `hkdf2` / `split()` for session keys. `hkdfSync` only for the SAS. Not `deriveKeyFromPassphrase`.
7. **Capabilities.** Default: PR 2 advertises `dm.v1` only. Do not advertise disabled names. Unknown future types are parsed and ignored.
8. **Storage.** Default: `idKey` in `securityVault` (`bothub-vault.json` / `safeStorage`). Metadata and transcripts in `userData/peer-sync/`. Not the renderer room store.
9. **History.** Default: nothing before `joinedEpoch`.
10. **Relay.** Default: PR 4 only. Self-hosted, stateless, 64 KiB opaque frames, no BotArk-operated relay. Ship a tiny reference process and the transport hook.
11. **Approval.** Default: peer-specific confirm. Bots stay off until the owner enables them. Not the Hermes approval list, and not `MobileWorkspaceSnapshot.approvals`.
12. **First dispatch target.** Which platform adapter should PR 3b call first — one whose account-wide memory can be bypassed or disabled?
13. **Validation.** Introduce `zod` for envelopes, or keep hand-written checks in the style of `validateMobileRoomCreateInput`?
14. **Port.** Which default listen port, other than mobile sync’s `19472`?
15. **Roster cap.** Is 16 participants, including bots, the right PR 3a limit?
