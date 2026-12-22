/** Resize a chat textarea to its content height, capped at maxHeight. Returns whether it exceeds one line. */
export function resizeComposerTextarea(
  textarea: Pick<HTMLTextAreaElement, 'style' | 'scrollHeight'> | null,
  maxHeight: number
): boolean {
  if (!textarea) return false
  textarea.style.height = 'auto'
  textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`
  return textarea.scrollHeight > 40
}
