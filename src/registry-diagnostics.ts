/**
 * Shared registry diagnostics text hygiene: internal to the registry entry
 * and the test-only historical fixture — not part of the public surface.
 *
 * @module src/registry-diagnostics
 */

/**
 * Keep operator-visible diagnostics actionable without exposing the operator's
 * absolute home, store or endpoint paths in commands, panels or logs.
 */
export function sanitizeDiagnosticText(value: string): string {
  return String(value)
    .replace(/(['"])((?:[A-Za-z]:[\\/]|\/)[^'"\r\n]*)\1/gu, '$1<path>$1')
    .replace(/(^|[\s(=])((?:[A-Za-z]:[\\/]|\/)[^\s)\]]+)/gu, '$1<path>')
}
