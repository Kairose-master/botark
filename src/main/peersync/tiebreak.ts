/** One live socket per peer. The socket initiated by the lexicographically smaller peerId wins. */
export function initiatedBySmaller(localPeerId: string, remotePeerId: string, localInitiated: boolean): boolean {
  const smaller = localPeerId < remotePeerId ? localPeerId : remotePeerId
  const initiator = localInitiated ? localPeerId : remotePeerId
  return initiator === smaller
}

/** True when the existing socket stays and the incoming one is closed. */
export function keepExistingSocket(
  existingInitiatedBySmaller: boolean,
  incomingInitiatedBySmaller: boolean
): boolean {
  if (incomingInitiatedBySmaller && !existingInitiatedBySmaller) return false
  return true
}
