export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value }
}

export function fail(
  code: string,
  message: string,
  detail?: Readonly<Record<string, string>>,
): {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message: string
    readonly detail?: Readonly<Record<string, string>>
  }
} {
  return {
    ok: false,
    error: detail === undefined ? { code, message } : { code, message, detail },
  }
}
