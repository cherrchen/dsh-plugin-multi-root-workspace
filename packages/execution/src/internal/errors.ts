/**
 * Stable execution-layer failures. Codes are part of the observable contract:
 * callers match them in tests and Host diagnostics instead of parsing text.
 */

export class ExecutionError extends Error {
  readonly code: string
  readonly detail: Readonly<Record<string, unknown>> | undefined

  constructor(code: string, message: string, detail?: Readonly<Record<string, unknown>>) {
    super(message)
    this.name = 'ExecutionError'
    this.code = code
    this.detail = detail
  }
}

/** Raised when a runtime dialect/profile cannot be recognized or rewritten. */
export class DialectUnrecognizedError extends ExecutionError {
  constructor(message: string) {
    super('DIALECT_UNRECOGNIZED', message)
    this.name = 'DialectUnrecognizedError'
  }
}

/** Raised when the requested confinement cannot be produced on this host. */
export class SandboxUnavailableError extends ExecutionError {
  readonly mode: string

  constructor(mode: string, message: string) {
    super('SANDBOX_UNAVAILABLE', message)
    this.name = 'SandboxUnavailableError'
    this.mode = mode
  }
}

/** Raised by the Enhanced filesystem provider; mirrors the DSH `FS_*` namespace. */
export class FsExecutionError extends ExecutionError {
  constructor(code: string, message: string, detail?: Readonly<Record<string, unknown>>) {
    super(code, message, detail)
    this.name = 'FsExecutionError'
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

/** Convert an errno failure into the frozen `FS_*` vocabulary. */
export function classifyFsError(verb: string, displayPath: string, error: unknown): unknown {
  if (error instanceof ExecutionError) return error
  const code = codeOf(error)
  if (code === undefined) return error
  if (error instanceof Error && (error.name === 'AbortError' || code === 'ABORT_ERR')) {
    return new FsExecutionError('FS_ABORTED', `${verb} aborted`)
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new FsExecutionError('FS_NOT_FOUND', `cannot ${verb} "${displayPath}": not found`, { cause: error })
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new FsExecutionError('FS_PERMISSION_DENIED', `cannot ${verb} "${displayPath}": permission denied`, { cause: error })
  }
  if (code === 'EISDIR') {
    return new FsExecutionError('FS_NOT_REGULAR_FILE', `cannot ${verb} "${displayPath}": not a regular file`, { cause: error })
  }
  if (code === 'ENOTEMPTY' || code === 'EEXIST') {
    return new FsExecutionError('FS_IO_ERROR', `cannot ${verb} "${displayPath}": ${errorMessage(error)}`, { cause: error })
  }
  return new FsExecutionError('FS_IO_ERROR', `cannot ${verb} "${displayPath}": ${errorMessage(error)}`, { cause: error })
}
