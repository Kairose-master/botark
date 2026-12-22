# Self-hosted PeerSync micro-relay

Optional. Off by default. There is no BotArk-hosted relay.

The process forwards opaque Noise frames between two desktops that cannot open a direct LAN or Tailscale socket. It does not create accounts, does not hold a vault, and does not write messages to disk.

## Run

```bash
HOST=127.0.0.1 PORT=38472 npm run peer-sync-relay
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `38472` | Bind port |
| `RELAY_MAX_PAYLOAD` | `65580` | WebSocket `maxPayload`, set before any frame is buffered |
| `RELAY_RECIPIENT_FRAME_CAP` | `192` | Frames per recipient per 10s window |
| `RELAY_RECIPIENT_BYTE_CAP` | `524288` | Bytes per recipient per 10s window |
| `RELAY_SENDER_FRAME_CAP` | `192` | Frames per sender per 10s window |
| `RELAY_IP_FRAME_CAP` | `256` | Frames per IP per 10s window |
| `RELAY_IP_CONNECTION_CAP` | `8` | Concurrent connections per IP |
| `RELAY_HANDSHAKE_TIMEOUT_MS` | `10000` | Registration timeout |
| `RELAY_IDLE_TIMEOUT_MS` | `120000` | Idle disconnect |

`--host` and `--port` override the environment. `--help` prints this list. The npm script loads the TypeScript sources through Node's strip-only TypeScript support so the relay can run without a separate compile step.

Put TLS in front of a remote relay (`wss://`). Plain `ws://` is accepted by the desktop only for loopback, RFC1918 LAN, and Tailscale CGNAT.

## Desktop

Settings → Peer Sync → **Self-Hosted Relay (Optional)**. Paste the relay URL, enable it, and save. Both desktops need the same relay if direct dialing cannot reach the other side. Direct LAN / Tailscale stays primary.

The relay URL is stored in `userData/peer-sync/relay.json` with mode `0600`. Clearing the setting turns the relay off.

## What the relay sees

1. A WebSocket upgrade to `/peer-sync-relay/v1`.
2. A challenge nonce.
3. A registration signed by the peer's Ed25519 key.
4. Binary frames: destination `peerId` plus an opaque payload.

The payload is the same Noise handshake or transport frame the direct socket would have carried. The relay cannot decrypt it.
