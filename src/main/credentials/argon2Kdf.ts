import { argon2 as nativeArgon2 } from 'node:crypto'
import { argon2d as wasmArgon2d, argon2id as wasmArgon2id } from 'hash-wasm'
import { CredentialVaultError } from './errors'

export type Argon2Variant = 'argon2d' | 'argon2id'
export type Argon2Backend = 'auto' | 'native' | 'wasm'

/**
 * Defensive upper bounds for untrusted KDF parameters (Bitwarden sync responses and local
 * `.kdbx` headers). Bitwarden's UI caps at 100 iterations / 1024 MiB / 16 lanes; anything
 * beyond these limits is rejected before allocating memory to prevent local DoS.
 */
export const MAX_ARGON2_ITERATIONS = 100
export const MAX_ARGON2_MEMORY_KIB = 1024 * 1024
export const MAX_ARGON2_PARALLELISM = 16

export interface Argon2DeriveInput {
  variant: Argon2Variant
  password: Buffer
  salt: Buffer
  iterations: number
  memoryKiB: number
  parallelism: number
  tagLength?: number
  backend?: Argon2Backend
}

export function validateArgon2Parameters(input: {
  iterations: unknown
  memoryKiB: unknown
  parallelism: unknown
  tagLength?: unknown
  saltLength: number
}): { iterations: number; memoryKiB: number; parallelism: number; tagLength: number } {
  const { iterations, memoryKiB, parallelism } = input
  const tagLength = input.tagLength ?? 32
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < 1 ||
    iterations > MAX_ARGON2_ITERATIONS ||
    typeof parallelism !== 'number' ||
    !Number.isInteger(parallelism) ||
    parallelism < 1 ||
    parallelism > MAX_ARGON2_PARALLELISM ||
    typeof memoryKiB !== 'number' ||
    !Number.isInteger(memoryKiB) ||
    memoryKiB < 8 * parallelism ||
    memoryKiB > MAX_ARGON2_MEMORY_KIB ||
    typeof tagLength !== 'number' ||
    !Number.isInteger(tagLength) ||
    tagLength < 4 ||
    tagLength > 64 ||
    input.saltLength < 8 ||
    input.saltLength > 1024
  ) {
    throw new CredentialVaultError(
      'kdf_out_of_range',
      'Argon2 KDF parameters are invalid or exceed safe limits.'
    )
  }
  return { iterations, memoryKiB, parallelism, tagLength }
}

function argon2NativeAsync(
  variant: Argon2Variant,
  params: {
    message: Buffer
    nonce: Buffer
    parallelism: number
    tagLength: number
    memory: number
    passes: number
  }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    nativeArgon2(variant, params, (err, derived) => {
      if (err) reject(err)
      else resolve(Buffer.from(derived))
    })
  })
}

function isNativeUnsupported(error: unknown): boolean {
  if (typeof nativeArgon2 !== 'function') return true
  const code = (error as { code?: string } | null)?.code
  return code === 'ERR_CRYPTO_ARGON2_NOT_SUPPORTED' || code === 'ERR_METHOD_NOT_IMPLEMENTED'
}

/**
 * Derives key bytes with Argon2 v1.3 (RFC 9106).
 * Prefers Node 24's native OpenSSL `crypto.argon2` (libuv threadpool); Electron's BoringSSL
 * build exports the symbol but throws `ERR_CRYPTO_ARGON2_NOT_SUPPORTED`, so `auto` falls
 * back to the embedded WASM reference implementation in `hash-wasm`.
 * Caller retains ownership of `password` and `salt` and must zeroize the returned buffer.
 */
export async function deriveArgon2Key(input: Argon2DeriveInput): Promise<Buffer> {
  const { iterations, memoryKiB, parallelism, tagLength } = validateArgon2Parameters({
    iterations: input.iterations,
    memoryKiB: input.memoryKiB,
    parallelism: input.parallelism,
    tagLength: input.tagLength ?? 32,
    saltLength: input.salt.length
  })
  const backend = input.backend ?? 'auto'
  if (backend !== 'wasm' && typeof nativeArgon2 === 'function') {
    try {
      return await argon2NativeAsync(input.variant, {
        message: input.password,
        nonce: input.salt,
        parallelism,
        tagLength,
        memory: memoryKiB,
        passes: iterations
      })
    } catch (error) {
      if (backend === 'native' || !isNativeUnsupported(error)) {
        throw new CredentialVaultError('kdf_out_of_range', 'Argon2 key derivation failed.')
      }
    }
  }
  if (backend === 'native') {
    throw new CredentialVaultError('kdf_out_of_range', 'Native Argon2 is unavailable in this runtime.')
  }
  const wasmFn = input.variant === 'argon2d' ? wasmArgon2d : wasmArgon2id
  let wasmOut: Uint8Array | undefined
  try {
    wasmOut = await wasmFn({
      password: input.password,
      salt: input.salt,
      parallelism,
      iterations,
      memorySize: memoryKiB,
      hashLength: tagLength,
      outputType: 'binary'
    })
    return Buffer.from(wasmOut)
  } catch {
    throw new CredentialVaultError('kdf_out_of_range', 'Argon2 key derivation failed.')
  } finally {
    wasmOut?.fill(0)
  }
}
