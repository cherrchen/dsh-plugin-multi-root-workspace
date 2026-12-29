/** Win64 private NTFS objects. Keep non-share-delete directory handles until the operation ends. */
import { randomBytes } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import { fail, ok, type Lease, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { ProtectedStorePaths } from './protected-store.ts'
import { loadHostKoffiSync, type HostKoffi, type KoffiFunction, type KoffiLibrary } from './koffi.ts'

// Only adapter-created diagnostics can cross the Result boundary.
const diagnostics = new WeakMap<object, string>()

/** Create a fixed inspection failure shared with the NTFS sampler. */
export function inspectionFailure(message: 'unsafe Windows object' | 'invalid journal continuity'): Error {
  const error = new Error(message)
  diagnostics.set(error, message)
  return error
}

/** Never read native error text, including messages on foreign aggregates. */
export function windowsDiagnostic(error: unknown, fallback: string): string {
  return typeof error === 'object' && error !== null ? diagnostics.get(error) ?? fallback : fallback
}

const ptr = (b: Buffer) => Number(b.readBigUInt64LE())
const wide = (s: string) => Buffer.from(s + '\0', 'utf16le')
const required = (value: number, label: string) => {
  if (!value || value === -1) throw new Error('Windows ' + label + ' failed')
  return value
}

function resolver(library: KoffiLibrary) {
  const functions = new Map<string, KoffiFunction>()
  return (prototype: string) => {
    const existing = functions.get(prototype)
    if (existing) return existing
    const bound = library.func(prototype)
    functions.set(prototype, bound)
    return bound
  }
}

// Only DLL resolvers belong to the host. Token and object state stay per operation.
const bindings = new WeakMap<HostKoffi, { k: ReturnType<typeof resolver>; a: ReturnType<typeof resolver> }>()

function systemBindings(host: HostKoffi) {
  let pair = bindings.get(host)
  if (!pair) {
    pair = { k: resolver(host.load('kernel32.dll')), a: resolver(host.load('advapi32.dll')) }
    bindings.set(host, pair)
  }
  return pair
}

/** Drain owned handles once, even when a native close throws or returns FALSE. */
export function withHandles<T>(close: KoffiFunction, handles: number[], operation: () => T): T {
  const errors: unknown[] = []
  let value: T
  try { value = operation() } catch (error) { errors.push(error) }
  const primary = errors.length
  while (handles.length) {
    const handle = handles.pop()!
    try {
      if (!close(handle)) throw new Error('CloseHandle returned FALSE')
    } catch (error) { errors.push(error) }
  }
  if (errors.length > primary) {
    const detail = primary ? windowsDiagnostic(errors[0], '') : ''
    const message = 'Windows CloseHandle cleanup incomplete' + (detail ? ' after ' + detail : '')
    const failure = new AggregateError(errors, message)
    diagnostics.set(failure, message)
    throw failure
  }
  if (primary) throw errors[0]
  return value!
}

/** Retain the first release outcome without retrying a potentially recycled handle. */
export function releaseOnce(close: KoffiFunction, handles: number[]) {
  let failure: unknown
  return () => {
    if (failure) throw failure
    try { withHandles(close, handles, () => undefined) }
    catch (error) { failure = error; throw error }
  }
}

/** Load the Win64 kernel and security APIs from the host runtime. */
export function windowsNative() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Win64 required')
  const koffi = loadHostKoffiSync() as HostKoffi & {
    decode(address: number, type: string, length: number): string
  }
  const { k, a } = systemBindings(koffi)
  const close = k('int CloseHandle(intptr)')
  const free = k('intptr LocalFree(intptr)')
  const error = k('uint GetLastError()')
  const create = k('intptr CreateFileW(void *, uint, uint, void *, uint, uint, intptr)')
  const attributes = k('int GetFileInformationByHandleEx(intptr, int, void *, uint)')
  const getSecurity = a('uint GetSecurityInfo(intptr, int, uint, void *, void *, void *, void *, void *)')
  const toText = a('int ConvertSecurityDescriptorToStringSecurityDescriptorW(intptr, uint, uint, void *, void *)')
  const fromText = a('int ConvertStringSecurityDescriptorToSecurityDescriptorW(void *, uint, void *, void *)')
  const sidText = a('int ConvertSidToStringSidW(intptr, void *)')
  const openToken = a('int OpenProcessToken(intptr, uint, void *)')
  const info = a('int GetTokenInformation(intptr, int, void *, uint, void *)')
  const restricted = a('int IsTokenRestricted(intptr)')
  function text(output: Buffer): string {
    const address = ptr(output)
    try { return koffi.decode(address, 'char16_t', -1) } finally { free(address) }
  }
  function tokenSid(token: number): string {
    const data = Buffer.alloc(65536)
    const size = Buffer.alloc(4)
    const result = Buffer.alloc(8)
    if (restricted(token)) throw new Error('restricted token')
    required(info(token, 29, data, data.length, size), 'app container')
    if (data.readUInt32LE()) throw new Error('app container token')
    required(info(token, 25, data, data.length, size), 'token integrity')
    required(sidText(ptr(data), result), 'integrity SID')
    if (!/^S-1-16-(?:8192|8448|12288|16384)$/u.test(text(result))) throw new Error('unsupported integrity level')
    required(info(token, 2, data, data.length, size), 'token groups')
    const groups = data.readUInt32LE()
    if (groups > 2048) throw new Error('unverified token groups')
    for (let i = 0; i < groups; i++) {
      required(sidText(ptr(data.subarray(8 + 16 * i)), result), 'group SID')
      if (/^S-1-4-(?:\d+-){4}3$/u.test(text(result))) throw new Error('ambient restricted token')
    }
    required(info(token, 1, data, data.length, size), 'token user')
    required(sidText(ptr(data), result), 'token SID')
    return text(result)
  }
  function user(processHandle: number) {
    const handle = Buffer.alloc(8)
    required(openToken(processHandle, 8, handle), 'process token')
    return withHandles(close, [ptr(handle)], () => tokenSid(ptr(handle)))
  }
  const sid = user(-1)
  function descriptor<T>(dir: boolean, fn: (sa: Buffer) => T): T {
    const out = Buffer.alloc(8)
    required(fromText(wide('O:' + sid + 'D:P(A;' + (dir ? 'OICI' : '') + ';FA;;;' + sid + ')'), 1, out, null), 'descriptor')
    const sa = Buffer.alloc(24)
    sa.writeUInt32LE(24)
    out.copy(sa, 8)
    try { return fn(sa) } finally { free(ptr(out)) }
  }
  function securityText(address: number) {
    const out = Buffer.alloc(8)
    required(toText(address, 1, 5, out, null), 'DACL inspection')
    return text(out).replace('D:PAI(', 'D:P(')
  }
  // Windows renders some local SIDs using SDDL aliases. Compare native
  // renderings and independently require the binary owner and ACE trustee.
  const expectedFile = descriptor(false, sa => securityText(ptr(sa.subarray(8))))
  const expectedDirectory = descriptor(true, sa => securityText(ptr(sa.subarray(8))))
  const getAce = a('int GetAce(intptr, uint, void *)')
  const checkSid = (address: number) => {
    const result = Buffer.alloc(8)
    required(sidText(address, result), 'object SID')
    if (text(result) !== sid) throw new Error('foreign owner or trustee')
  }
  function inspect(handle: number, dir: boolean, privateObject: boolean, sidecar = false) {
    const tag = Buffer.alloc(8)
    const standard = Buffer.alloc(24)
    const identity = Buffer.alloc(24)
    required(attributes(handle, 9, tag, tag.length), 'attribute tag')
    required(attributes(handle, 1, standard, standard.length), 'standard information')
    required(attributes(handle, 18, identity, identity.length), 'FileIdInfo')
    if (tag.readUInt32LE() & 0x400 || tag.readUInt32LE(4) || standard[20] || !!standard[21] !== dir ||
      !dir && standard.readUInt32LE(16) !== 1 || identity.subarray(8).every(byte => !byte)) throw inspectionFailure('unsafe Windows object')
    if (privateObject) {
      const sd = Buffer.alloc(8)
      const owner = Buffer.alloc(8)
      const dacl = Buffer.alloc(8)
      if (getSecurity(handle, 1, 5, owner, null, dacl, null, sd)) throw new Error('Windows owner/DACL unavailable')
      try {
        const acl = securityText(ptr(sd))
        const inherited = expectedFile.replace('D:P(A;;', 'D:AI(A;ID;')
        if (acl !== (dir ? expectedDirectory : expectedFile) && !(sidecar && (acl === inherited || acl === inherited.replace('D:AI', 'D:')))) {
          throw new Error('unexpected Windows owner or DACL ' + acl.replaceAll(sid, 'SELF').replace(/S-1-[0-9-]+/gu, 'OTHER'))
        }
        const ace = Buffer.alloc(8)
        required(getAce(ptr(dacl), 0, ace), 'private ACL')
        checkSid(ptr(owner))
        checkSid(ptr(ace) + 8)
      } finally { free(ptr(sd)) }
    }
    return identity.toString('hex')
  }
  function open(path: string, dir: boolean, access = dir && path !== parse(path).root ? 0x200a0 : 0x20080, share = 3) {
    const handle = create(wide(path), access, share, null, 3, dir ? 0x2200000 : 0x200000, 0)
    if (handle === -1) throw new Error('Windows open failed ' + error())
    return handle
  }
  function pin(path: string, handles: number[], privateRoot?: string) {
    if (!/^[A-Za-z]:\\/u.test(path) || resolve(path) !== path || path.slice(2).includes(':') || [...path].some(ch => ch.charCodeAt(0) < 32)) throw new Error('local drive required')
    let current = parse(path).root
    const volume = wide(current)
    const fs = Buffer.alloc(64)
    if (k('uint GetDriveTypeW(void *)')(volume) !== 3 ||
        !k('int GetVolumeInformationW(void *, void *, uint, void *, void *, void *, void *, uint)')(volume, null, 0, null, null, null, fs, 32) ||
        fs.toString('utf16le').split('\0')[0] !== 'NTFS') throw new Error('fixed NTFS volume required')
    for (const part of ['', ...path.slice(current.length).split(sep).filter(Boolean)]) {
      if (/[. ]$/u.test(part)) throw new Error('ambiguous path component')
      current = join(current, part)
      // Attribute and READ_CONTROL queries alone bypass share accounting.
      // FILE_TRAVERSE (the FILE_EXECUTE bit) counts as read without listing
      // children. The drive root cannot be renamed and needs only inspection.
      const handle = open(current, true)
      handles.push(handle)
      inspect(handle, true, current === privateRoot)
    }
    return handles.at(-1)!
  }
  return { k, a, user, tokenSid, sid, open, create, inspect, descriptor, pin, error, close }
}

type Win = ReturnType<typeof windowsNative>

function scoped<T>(fn: (win: Win, handles: number[]) => T): Result<T> {
  try {
    const win = windowsNative()
    const handles: number[] = []
    return ok(withHandles(win.close, handles, () => fn(win, handles)))
  } catch (error) { return fail('store-path-unsafe', windowsDiagnostic(error, 'Windows Store verification failed')) }
}

function verifyFile(win: Win, path: string) {
  const handle = win.open(path, false)
  return withHandles(win.close, [handle], () => win.inspect(handle, false, true, /-(?:wal|shm|journal)$/u.test(path)))
}

/** Recheck a private SQLite object before or after a driver operation. */
export function verifyWindowsObject(path: string, directory: boolean): Result<true> {
  return scoped((win, handles) => {
    const parent = directory ? path : dirname(path)
    win.pin(parent, handles, parent)
    if (!directory) verifyFile(win, path)
    return true as const
  })
}

/** One synchronous SQLite group inspection. No handle, token snapshot or
 * file verdict survives the call. Recheck the pinned chain for each sibling. */
export function verifyWindowsDatabaseFiles(database: string): Result<{ main: boolean; sidecar: boolean }> {
  // A missing group needs no token. Preserve the first filesystem error
  // even when the native token would be unavailable.
  let win: Win | undefined
  const handles: number[] = []
  try {
    return withHandles(handle => win!.close(handle), handles, () => {
      const parent = dirname(database)
      let main = false
      let sidecar = false
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const path = database + suffix
        try {
          lstatSync(path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
          return fail('store-file-unsafe', 'cannot inspect the SQLite file')
        }
        if (!win) {
          win = windowsNative()
          win.pin(parent, handles, parent)
        } else {
          for (const handle of handles) win.inspect(handle, true, handle === handles.at(-1))
        }
        verifyFile(win, path)
        if (suffix === '') main = true
        else sidecar = true
      }
      return ok({ main, sidecar })
    })
  } catch (error) { return fail('store-path-unsafe', windowsDiagnostic(error, 'Windows Store verification failed')) }
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

/** Create one private DB or quarantine sidecar without inheriting a caller handle. */
export function createWindowsPrivateFile(path: string): Result<true> {
  return scoped((win, handles) => {
    win.pin(dirname(path), handles, dirname(path))
    const file = win.descriptor(false, sa => required(win.create(wide(path), 0xc0000000, 0, sa, 1, 0x200000, 0), 'exclusive file creation'))
    handles.push(file)
    win.inspect(file, false, true)
    return true as const
  })
}

/** Create or verify the fixed Store and identity layout on local NTFS. */
export function windowsLayout(paths: ProtectedStorePaths, create: boolean, exclusiveRoot = false): Result<true> {
  return scoped((win, handles) => {
    const root = dirname(paths.identityDirectory)
    const stores = dirname(paths.directory)
    win.pin(dirname(root), handles)
    const fresh = new Set<string>()
    const mkdir = win.k('int CreateDirectoryW(void *, void *)')
    for (const path of [root, paths.identityDirectory, stores, paths.directory]) {
      if (path === root && exclusiveRoot && exists(path)) throw new Error('installation root exists')
      if (create && (path === root && exclusiveRoot || !exists(path))) {
        if (path === paths.identityDirectory && exists(stores)) throw new Error('missing identity directory')
        win.descriptor(true, sa => required(mkdir(wide(path), sa), 'private directory creation'))
        fresh.add(path)
      }
      const handle = win.open(path, true)
      handles.push(handle)
      win.inspect(handle, true, true)
    }
    for (const name of readdirSync(stores)) {
      if (!/^store-[a-f0-9]{64}$/u.test(name)) throw new Error('unexpected Store directory')
      const h = win.open(join(stores, name), true)
      withHandles(win.close, [h], () => win.inspect(h, true, true))
    }
    const files = [paths.identityDatabase, paths.installKey, paths.database, paths.lease]
    for (const dir of [paths.identityDirectory, paths.directory]) {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (files.includes(path)) continue
        if (!/^(?:registry|identity)\.sqlite-(?:wal|shm|journal)$/u.test(name) ||
          !files.includes(path.replace(/-(?:wal|shm|journal)$/u, ''))) throw new Error('unexpected Store file')
        verifyFile(win, path)
      }
    }
    for (const path of files) {
      if (fresh.has(dirname(path))) {
        const h = win.descriptor(false, sa => required(win.create(wide(path), 0xc0000000, 0, sa, 1, 0x200000, 0), 'exclusive file creation'))
        withHandles(win.close, [h], () => {
          win.inspect(h, false, true)
          if (path === paths.installKey) {
            const written = Buffer.alloc(4)
            required(win.k('int WriteFile(intptr, void *, uint, void *, void *)')(h, randomBytes(32), 32, written, null), 'install key creation')
            if (written.readUInt32LE() !== 32) throw new Error('short key write')
          }
          required(win.k('int FlushFileBuffers(intptr)')(h), 'flush')
        })
      }
      verifyFile(win, path)
    }
    if (lstatSync(paths.installKey).size !== 32) throw new Error('incorrect installation key size')
    return true as const
  })
}

/** Hold the lease file with no permitted sharing, including delete sharing. */
export function windowsLease(path: string, identity: Pick<Lease, 'store' | 'ownerInstance' | 'leaseNonce'>): Result<Lease> {
  const result = scoped((win, handles) => {
    win.pin(dirname(path), handles, dirname(path))
    const h = win.create(wide(path), 0xc0000000, 0, null, 3, 0x200000, 0)
    if (h === -1) return win.error() === 32 ? 'busy' : 'unavailable'
    handles.push(h)
    const id = win.inspect(h, false, true)
    let held = true
    const release = releaseOnce(win.close, handles.slice())
    const lease = {
      ...identity,
      assertHeld(): Result<true> {
        try {
          if (held && win.inspect(h, false, true) === id) return ok(true)
        } catch { /* cannot establish continuity */ }
        return fail('lease-lost', 'the Windows Store handle is unavailable')
      },
      async dispose() {
        held = false
        release()
      },
    }
    handles.length = 0
    return lease
  })
  if (!result.ok) return result
  if (result.value === 'busy') return fail('registry-contended', 'another Windows Store holder is active')
  if (result.value === 'unavailable') return fail('capability-missing', 'Windows requires a prepared private lease')
  return ok(result.value)
}

/** Read a verified installation key while holding the parent directory. */
export function windowsKey(path: string): Result<Buffer> {
  return scoped((win, handles) => {
    if (basename(path) !== 'install.key') throw new Error('invalid installation key name')
    win.pin(dirname(path), handles, dirname(path))
    const h = win.open(path, false, 0x80000000, 1)
    handles.push(h)
    win.inspect(h, false, true)
    const bytes = Buffer.alloc(33)
    const count = Buffer.alloc(4)
    required(win.k('int ReadFile(intptr, void *, uint, void *, void *)')(h, bytes, 33, count, null), 'key read')
    if (count.readUInt32LE() !== 32) throw new Error('invalid key size')
    return bytes.subarray(0, 32)
  })
}
