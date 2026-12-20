/**
 * A native modal makes underlying DOM inert, but window/document capture listeners
 * would still run app-level shortcuts unless they explicitly yield to the modal.
 */
export function nativeModalOwnsShortcuts(): boolean {
  return document.querySelector('dialog[open][data-own-shortcuts]') !== null
}
