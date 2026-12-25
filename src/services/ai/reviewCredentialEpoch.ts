// Opaque session identity, never a secret. Keep shared Review UI independent of Web key storage.
let webEpoch = {}
const listeners = new Set<() => void>()
export const getReviewWebEpoch = () => webEpoch
export function rotateReviewWebEpoch() {
  webEpoch = {}
  listeners.forEach(fn => fn())
}
export function subscribeReviewWebEpoch(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
