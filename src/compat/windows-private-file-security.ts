/** Owner-only file security descriptors and same-handle ACL verification.
 *
 * `withDescriptor` hands out a freshly built self-relative descriptor —
 * protected DACL granting full access to the current process owner only —
 * for kernel object creation (NtCreateFile OBJECT_ATTRIBUTES), so a file or
 * directory is born with a POSIX-0600-style boundary and never crosses an
 * insecure by-path chmod window. `assertPrivate` reads a live handle's real
 * owner and DACL: the owner must be the current user, the DACL must be present
 * and protected (SE_DACL_PRESENT | SE_DACL_PROTECTED), and every ACE must be a
 * standard, non-inherited ACCESS_ALLOWED grant to the owner, SYSTEM, or
 * Administrators — the normal trusted Windows boundary — and nobody else.
 * Anything else fails closed; secrets and SIDs are never exported or logged.
 */

import type { Koffi } from './koffi.ts'
import type { NativeFunction, NativePointer } from './windows-native.ts'

/** Stable refusal reasons. They never carry a SID, DACL byte or path. */
export type WindowsSecurityRefusalReason =
  | 'native-security-unavailable'
  | 'native-security-verification-failed'
  | 'owner-mismatch'
  | 'dacl-missing'
  | 'dacl-inherited'
  | 'acl-inheritance-enabled'
  | 'dacl-malformed'
  | 'untrusted-ace'
  | 'owner-grant-missing'

const refusal = (reason: WindowsSecurityRefusalReason = 'native-security-verification-failed'): Error =>
  Object.assign(new Error('Windows private file security could not be verified'), {
    code: 'EACCES',
    windowsSecurityReason: reason,
  })

/** The stable reason carried by a private-security refusal, when this is one. */
export function windowsSecurityRefusalReason(error: unknown): WindowsSecurityRefusalReason | undefined {
  const reason = (error as { windowsSecurityReason?: unknown } | undefined)?.windowsSecurityReason
  return typeof reason === 'string' ? reason as WindowsSecurityRefusalReason : undefined
}

export function windowsPrivateFileSecurity(koffi: Koffi) {
  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  const bind = (library: ReturnType<Koffi['load']>, name: string, returns: string, args: readonly string[]): NativeFunction =>
    library.func(name, returns, [...args]) as unknown as NativeFunction
  const close = bind(kernel32, 'CloseHandle', 'int', ['intptr'])
  const localFree = bind(kernel32, 'LocalFree', 'intptr', ['intptr'])
  const openToken = bind(advapi32, 'OpenProcessToken', 'int', ['intptr', 'uint32', 'void*'])
  const tokenInfo = bind(advapi32, 'GetTokenInformation', 'int', ['intptr', 'int', 'void*', 'uint32', 'void*'])
  const toStringSid = bind(advapi32, 'ConvertSidToStringSidW', 'int', ['void*', 'void*'])
  const getSecurityInfo = bind(advapi32, 'GetSecurityInfo', 'uint32', ['intptr', 'int', 'uint32', 'void*', 'void*', 'void*', 'void*', 'void*'])
  const getControl = bind(advapi32, 'GetSecurityDescriptorControl', 'int', ['void*', 'void*', 'void*'])
  const getAclInfo = bind(advapi32, 'GetAclInformation', 'int', ['void*', 'void*', 'uint32', 'int'])
  const getAce = bind(advapi32, 'GetAce', 'int', ['void*', 'uint32', 'void*'])
  const createDescriptor = bind(advapi32, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', 'int', ['str16', 'uint32', 'void*', 'void*'])

  /** String form of a kernel SID pointer (LocalFree'd after decode). */
  function sidString(sid: bigint): string {
    if (sid === 0n) throw refusal('native-security-verification-failed')
    const out = Buffer.alloc(8)
    if (toStringSid(sid, out) === 0) throw refusal('native-security-verification-failed')
    const address = out.readBigUInt64LE()
    try {
      const value = String(koffi.decode(address, 'char16_t', -1))
      if (!/^S-1-(?:[0-9]+-)*[0-9]+$/u.test(value)) throw refusal('native-security-verification-failed')
      return value
    } finally { localFree(address) }
  }

  // TOKEN_QUERY on the current process pseudohandle; TokenUser (class 1).
  const tokenOut = Buffer.alloc(8)
  if (openToken(-1, 0x0008, tokenOut) === 0) throw refusal('native-security-verification-failed')
  const token = tokenOut.readBigUInt64LE()
  let owner: string
  try {
    const data = Buffer.alloc(1024)
    if (tokenInfo(token, 1, data, data.length, Buffer.alloc(4)) === 0) throw refusal('native-security-verification-failed')
    owner = sidString(data.readBigUInt64LE())
  } finally { close(token) }

  // The trusted boundary: the process owner plus the always-allowed system
  // accounts. Everyone/Users/other SIDs — even read-only — refuse.
  const allowed = new Set([owner, 'S-1-5-18', 'S-1-5-32-544'])

  /** Build `O:<owner>D:P(A;;FA;;;<owner>)` for one kernel object creation. */
  function withDescriptor<T>(use: (descriptor: bigint) => T): T {
    const out = Buffer.alloc(8)
    if (createDescriptor(`O:${owner}D:P(A;;FA;;;${owner})`, 1, out, null) === 0) throw refusal('native-security-verification-failed')
    const descriptor = out.readBigUInt64LE()
    if (descriptor === 0n) throw refusal('native-security-verification-failed')
    try { return use(descriptor) } finally { localFree(descriptor) }
  }

  /** Verify a live handle's real owner and DACL match the private boundary. */
  function assertPrivate(handle: NativePointer): void {
    const user = Buffer.alloc(8), dacl = Buffer.alloc(8), out = Buffer.alloc(8)
    // SE_FILE_OBJECT (1), OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION (1|4).
    if (getSecurityInfo(handle, 1, 5, user, null, dacl, null, out) !== 0) throw refusal('native-security-verification-failed')
    const descriptor = out.readBigUInt64LE()
    try {
      if (descriptor === 0n) throw refusal('dacl-missing')
      const actualOwner = sidString(user.readBigUInt64LE())
      if (actualOwner !== owner) throw refusal('owner-mismatch')
      const acl = dacl.readBigUInt64LE(), control = Buffer.alloc(2)
      // SE_DACL_PRESENT (0x0004) first, then SE_DACL_PROTECTED (0x1000): an
      // absent DACL and an inheriting DACL are different refusals.
      if (acl === 0n || getControl(descriptor, control, Buffer.alloc(4)) === 0) throw refusal('dacl-missing')
      const controlBits = control.readUInt16LE()
      if ((controlBits & 0x0004) === 0) throw refusal('dacl-missing')
      if ((controlBits & 0x1000) === 0) throw refusal('dacl-inherited')
      const aclSize = Buffer.alloc(12) // AclSizeInformation (class 2)
      if (getAclInfo(acl, aclSize, aclSize.length, 2) === 0) throw refusal('native-security-verification-failed')
      const count = aclSize.readUInt32LE()
      if (count === 0 || count > 256) throw refusal('dacl-malformed')
      let ownerGrant = false
      for (let i = 0; i < count; i++) {
        const aceOut = Buffer.alloc(8)
        if (getAce(acl, i, aceOut) === 0) throw refusal('native-security-verification-failed')
        const ace = aceOut.readBigUInt64LE()
        if (ace === 0n) throw refusal('dacl-malformed')
        const header = Buffer.from(koffi.decode(ace, 'uint8_t', 8) as number[])
        // AceType ACCESS_ALLOWED (0) only — deny/object/conditional entries
        // fail closed — and no INHERITED_ACE (0x10) ever.
        if (header[0] !== 0 || header.readUInt16LE(2) < 16) throw refusal('untrusted-ace')
        if ((header[1]! & 0x10) !== 0) throw refusal('acl-inheritance-enabled')
        const who = sidString(ace + 8n)
        if (!allowed.has(who)) throw refusal('untrusted-ace')
        // The owner needs a real, non-INHERIT_ONLY (0x08) grant.
        if (who === owner && (header[1]! & 0x08) === 0 && header.readUInt32LE(4) !== 0) ownerGrant = true
      }
      if (!ownerGrant) throw refusal('owner-grant-missing')
    } finally { if (descriptor !== 0n) localFree(descriptor) }
  }

  return { withDescriptor, assertPrivate }
}
