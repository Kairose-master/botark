import type { CredentialVaultErrorCode } from '@shared/credentialVault'

/** Typed broker error with a renderer-safe message (never includes secret material). */
export class CredentialVaultError extends Error {
  readonly code: CredentialVaultErrorCode

  constructor(code: CredentialVaultErrorCode, message: string) {
    super(message)
    this.name = 'CredentialVaultError'
    this.code = code
  }
}

export function toCredentialError(error: unknown): { code: CredentialVaultErrorCode; message: string } {
  if (error instanceof CredentialVaultError) {
    return { code: error.code, message: error.message }
  }
  return {
    code: 'autofill_failed',
    message: error instanceof Error ? error.message.slice(0, 200) : 'Credential operation failed'
  }
}
