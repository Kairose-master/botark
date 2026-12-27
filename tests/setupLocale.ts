/**
 * Pin Node.js 21+'s built-in `navigator.language` / `navigator.languages` to `en-US`
 * before any test module imports `prefsStore`.
 *
 * Without this, running Vitest on a non-English OS (e.g. `zh-CN`, `ja-JP`) causes
 * `usePrefsStore`'s initial state to match the host OS locale. Because Zustand v5's
 * `useSyncExternalStore` server snapshot (`renderToStaticMarkup`) reads
 * `getInitialState()`, even tests that call `usePrefsStore.setState({ locale: 'en' })`
 * still render host-locale copy under SSR.
 *
 * Keeping the properties `configurable: true` (and leaving `globalThis.navigator`
 * itself configurable) preserves full compatibility with tests that stub `navigator`.
 */
if (typeof globalThis.navigator === 'object' && globalThis.navigator !== null) {
  Object.defineProperty(globalThis.navigator, 'language', {
    value: 'en-US',
    configurable: true,
    enumerable: true
  })
  Object.defineProperty(globalThis.navigator, 'languages', {
    value: Object.freeze(['en-US']),
    configurable: true,
    enumerable: true
  })
}
