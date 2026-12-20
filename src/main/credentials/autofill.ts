import type { CredentialDomainMatchMode } from '@shared/credentialVault'
import { isDomainAllowed, parseCredentialTargetUrl, registrableDomain } from './domainPolicy'
import { CredentialVaultError } from './errors'

export interface AutofillWebContentsLike {
  isDestroyed(): boolean
  getURL(): string
  executeJavaScript(script: string, userGesture?: boolean): Promise<unknown>
}

export interface AutofillScriptOptions {
  username: string
  password: string
  allowedDomains: readonly string[]
  matchMode: CredentialDomainMatchMode
  expectedProtocol: string
  expectedHostname: string
  allowLoopbackHttp: boolean
  submit: boolean
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * Builds a self-contained main-frame autofill script. Arguments are JSON-encoded with
 * `<`, `>`, U+2028, and U+2029 escaped so hostile password characters cannot break out
 * of the literal. The script returns fill booleans only — never input values.
 */
export function buildAutofillScript(options: AutofillScriptOptions): string {
  const cfg = {
    ...options,
    expectedRegistrable:
      options.matchMode === 'etld1' ? registrableDomain(options.expectedHostname) ?? null : null,
    allowedRegistrable:
      options.matchMode === 'etld1'
        ? options.allowedDomains
            .map((domain) => registrableDomain(domain))
            .filter((domain): domain is string => Boolean(domain))
        : []
  }
  return `(() => {
  const CFG = ${safeJsonForInlineScript(cfg)};
  const fail = (error) => { CFG.username = ''; CFG.password = ''; return { ok: false, error }; };
  try {
    if (window.top !== window.self) return fail('subframe_blocked');
    const rawHost = String(location.hostname || '').replace(/^\\[|\\]$/g, '').toLowerCase().replace(/\\.$/, '');
    const isLoopback = rawHost === 'localhost' || rawHost === '::1' || /^127(?:\\.\\d{1,3}){3}$/.test(rawHost);
    if (location.protocol !== 'https:' && !(CFG.allowLoopbackHttp && location.protocol === 'http:' && isLoopback)) {
      return fail('origin_mismatch');
    }
    if (location.protocol !== CFG.expectedProtocol || rawHost !== CFG.expectedHostname) {
      return fail('origin_mismatch');
    }
    const exact = CFG.allowedDomains.some((d) => rawHost === d);
    const etldOk = CFG.matchMode === 'etld1' &&
      CFG.expectedRegistrable &&
      CFG.allowedRegistrable.includes(CFG.expectedRegistrable) &&
      (rawHost === CFG.expectedRegistrable || rawHost.endsWith('.' + CFG.expectedRegistrable));
    if (!exact && !etldOk) return fail('origin_mismatch');

    const visible = (el) => {
      if (!el || el.disabled || el.readOnly) return false;
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      return el.getAttribute('aria-hidden') !== 'true';
    };
    const setNativeValue = (el, value) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor && descriptor.set) descriptor.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const passwords = Array.from(document.querySelectorAll('input[type="password"]')).filter(visible);
    const passwordEl = passwords.find((el) => el.autocomplete === 'current-password' || !el.autocomplete) || passwords[0];
    if (!passwordEl) return fail('no_password_field');

    const scope = passwordEl.form || document;
    const candidates = Array.from(scope.querySelectorAll('input')).filter((el) => {
      if (el === passwordEl || !visible(el)) return false;
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return type === 'text' || type === 'email' || type === 'tel';
    });
    const score = (el) => {
      const hint = [el.autocomplete, el.name, el.id, el.placeholder, el.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
      if (/username|user-name|email|login|account|用户|邮箱|账号/.test(hint)) return 0;
      if (el.type === 'email') return 1;
      return 2;
    };
    const ordered = candidates
      .filter((el) => !passwordEl.form || (el.compareDocumentPosition(passwordEl) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      .sort((a, b) => score(a) - score(b));
    const usernameEl = ordered[0] || candidates[0];

    const filled = [];
    if (usernameEl && CFG.username) {
      setNativeValue(usernameEl, CFG.username);
      filled.push('username');
    }
    setNativeValue(passwordEl, CFG.password);
    filled.push('password');
    CFG.username = '';
    CFG.password = '';

    let submitted = false;
    if (CFG.submit && passwordEl.form) {
      if (String(location.hostname || '').replace(/^\\[|\\]$/g, '').toLowerCase() !== CFG.expectedHostname || location.protocol !== CFG.expectedProtocol) {
        return fail('origin_mismatch');
      }
      if (typeof passwordEl.form.requestSubmit === 'function') passwordEl.form.requestSubmit();
      else passwordEl.form.submit();
      submitted = true;
    }
    return { ok: true, filled, submitted };
  } catch (_err) {
    return fail('autofill_failed');
  }
})()`
}

export interface AutofillExecutionOptions {
  username: string
  password: Buffer
  allowedDomains: readonly string[]
  matchMode: CredentialDomainMatchMode
  submit: boolean
}

export interface AutofillExecutionResult {
  origin: string
  filled: Array<'username' | 'password'>
  submitted: boolean
}

/**
 * Injects credentials directly into a BotArk-managed WebContentsView after verifying
 * the browser-process authoritative top-frame URL against the entry's domain policy.
 * Never executes script on an unverified or mismatched origin.
 */
export async function autofillIntoWebContents(
  contents: AutofillWebContentsLike | undefined,
  options: AutofillExecutionOptions
): Promise<AutofillExecutionResult> {
  if (!contents || contents.isDestroyed()) {
    throw new CredentialVaultError('view_unavailable', 'The target isolated web session is closed.')
  }
  const currentUrl = contents.getURL()
  const parsed = parseCredentialTargetUrl(currentUrl)
  if (!isDomainAllowed(parsed.hostname, options.allowedDomains, options.matchMode)) {
    throw new CredentialVaultError(
      'origin_mismatch',
      `Refused autofill: current page (${parsed.origin}) does not match the entry's allowed domains.`
    )
  }

  const script = buildAutofillScript({
    username: options.username,
    password: options.password.toString('utf8'),
    allowedDomains: options.allowedDomains,
    matchMode: options.matchMode,
    expectedProtocol: parsed.url.protocol,
    expectedHostname: parsed.hostname,
    allowLoopbackHttp: parsed.isLoopbackHttp,
    submit: options.submit
  })
  let rawResult: unknown
  try {
    rawResult = await contents.executeJavaScript(script, true)
  } catch {
    throw new CredentialVaultError('autofill_failed', 'Could not complete autofill in the target web session.')
  }
  if (!rawResult || typeof rawResult !== 'object') {
    throw new CredentialVaultError('autofill_failed', 'Autofill did not return a valid status.')
  }
  const result = rawResult as { ok?: unknown; error?: unknown; filled?: unknown; submitted?: unknown }
  if (result.ok !== true) {
    if (result.error === 'origin_mismatch' || result.error === 'subframe_blocked') {
      throw new CredentialVaultError('origin_mismatch', 'Page origin changed before autofill could run.')
    }
    throw new CredentialVaultError(
      'autofill_failed',
      result.error === 'no_password_field'
        ? 'No visible password field was found on this page.'
        : 'Autofill failed on the target page.'
    )
  }
  const filled: Array<'username' | 'password'> = Array.isArray(result.filled)
    ? result.filled.filter((f): f is 'username' | 'password' => f === 'username' || f === 'password')
    : []
  return {
    origin: parsed.origin,
    filled,
    submitted: result.submitted === true
  }
}
