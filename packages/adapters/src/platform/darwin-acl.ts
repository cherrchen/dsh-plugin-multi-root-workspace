/** Per-call Darwin ACL presence check. Only the native bindings are reusable. */
import { loadHostKoffiSync } from './koffi.ts'

function bindFilesec() {
  const libc = loadHostKoffiSync().load('/usr/lib/libSystem.B.dylib')
  // Koffi represents opaque pointers as bigint. The shared adapter types
  // otherwise cover only integer-returning functions with buffer arguments.
  const bind = libc.func.bind(libc) as unknown as <T>(prototype: string) => T
  return {
    init: bind<() => bigint | null>('void *filesec_init(void)'),
    stat: bind<(path: string, stat: Buffer, security: bigint) => number>('int lstatx_np(const char *path, void *st, void *security)'),
    query: bind<(security: bigint, property: number, present: Buffer) => number>('int filesec_query_property(void *security, int property, void *present)'),
    free: bind<(security: bigint) => void>('void filesec_free(void *security)'),
  }
}

let bindings: ReturnType<typeof bindFilesec> | undefined

/** Return true only for a successful no-follow observation with FILESEC_ACL absent.
 * @param path - the same absolute path passed to ls.
 * @returns false requests the full live observation.
 */
export function hasNoDarwinAcl(path: string): boolean {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || /[\0\r\n]/u.test(path)) return false
  try {
    const api = bindings ??= bindFilesec()
    const security = api.init()
    if (security === null || security === 0n) return false
    try {
      // Darwin arm64 struct stat is 144 bytes. Use a fresh filesec for each path.
      if (api.stat(path, Buffer.alloc(144), security) !== 0) return false
      const present = Buffer.alloc(4, 0xff)
      return api.query(security, 5 /* FILESEC_ACL */, present) === 0 && present.readInt32LE() === 0
    } finally {
      api.free(security)
    }
  } catch {
    return false
  }
}
