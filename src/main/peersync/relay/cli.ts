/**
 * Standalone self-hosted PeerSync micro-relay.
 *
 *   HOST=127.0.0.1 PORT=38472 npm run peer-sync-relay
 *
 * No accounts, no vault, no disk writes. Ciphertext is forwarded and forgotten.
 */
import { OpaqueRelay } from './server'
import { RELAY_DEFAULT_PORT, type RelayLimitOverrides } from './limits'

function envInt(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`)
  }
  return value
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  if (index < 0) return undefined
  return process.argv[index + 1]
}

function readConfig(): { host: string; port: number; limits: RelayLimitOverrides } {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(`PeerSync opaque micro-relay

Usage: npm run peer-sync-relay -- [--host HOST] [--port PORT]

Environment:
  HOST                         Bind address (default 127.0.0.1)
  PORT                         Bind port (default ${RELAY_DEFAULT_PORT})
  RELAY_MAX_PAYLOAD            WebSocket maxPayload before buffering
  RELAY_RECIPIENT_FRAME_CAP    Per-recipient frames per window
  RELAY_RECIPIENT_BYTE_CAP     Per-recipient bytes per window
  RELAY_SENDER_FRAME_CAP       Per-sender frames per window
  RELAY_IP_FRAME_CAP           Per-IP frames per window
  RELAY_IP_CONNECTION_CAP      Concurrent connections per IP
  RELAY_IDLE_TIMEOUT_MS        Idle disconnect
  RELAY_HANDSHAKE_TIMEOUT_MS   Registration timeout
`)
    process.exit(0)
  }
  const host = argValue('--host') ?? process.env.HOST ?? '127.0.0.1'
  const port = Number(argValue('--port') ?? process.env.PORT ?? RELAY_DEFAULT_PORT)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be from 1 through 65535')
  }
  return {
    host,
    port,
    limits: {
      maxPayload: envInt('RELAY_MAX_PAYLOAD'),
      recipientFrameCap: envInt('RELAY_RECIPIENT_FRAME_CAP'),
      recipientByteCap: envInt('RELAY_RECIPIENT_BYTE_CAP'),
      senderFrameCap: envInt('RELAY_SENDER_FRAME_CAP'),
      ipFrameCap: envInt('RELAY_IP_FRAME_CAP'),
      ipConnectionCap: envInt('RELAY_IP_CONNECTION_CAP'),
      idleTimeoutMs: envInt('RELAY_IDLE_TIMEOUT_MS'),
      handshakeTimeoutMs: envInt('RELAY_HANDSHAKE_TIMEOUT_MS')
    }
  }
}

async function main(): Promise<void> {
  const config = readConfig()
  const relay = new OpaqueRelay({ host: config.host, port: config.port, ...config.limits })
  await relay.start()
  process.stdout.write(`PeerSync relay listening on ${relay.url}\n`)
  const shutdown = () => {
    void relay.stop().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
})
