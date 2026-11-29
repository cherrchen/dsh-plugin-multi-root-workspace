/** Backend-independent fixed authorized_keys editor. The argv is an internal
 * trusted SSH transport prefix, never caller-controlled wire input. */
import { ManifestError } from '../manifest.ts'
import { CredentialError, type ExecFile } from '../personal/credentials.ts'
import { RemoteOperationError } from '../personal/operations.ts'

const ACK = 'dsh-access-key-ok\n'
const ID = /^[0-9a-f]{12}$/u
const LINE = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2}) dsh-([0-9a-f]{12})$/u

const generationFailed = (): CredentialError => new CredentialError('credential-generation-failed', 'the SSH access key could not be generated or validated')
const reconcileRequired = (): RemoteOperationError => new RemoteOperationError('access-key-reconcile-required', 'the remote authorized_keys edit outcome is uncertain; inspect and reconcile before retrying')

function validEd25519Blob(encoded: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) || encoded.length % 4 === 1) return false
  const bytes = Buffer.from(encoded, 'base64')
  const readString = (offset: number): { value: Buffer; next: number } | undefined => {
    if (offset + 4 > bytes.length) return undefined
    const length = bytes.readUInt32BE(offset)
    if (length > 1024 || offset + 4 + length > bytes.length) return undefined
    return { value: bytes.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length }
  }
  const type = readString(0)
  const key = type === undefined ? undefined : readString(type.next)
  return type?.value.toString() === 'ssh-ed25519' && key?.next === bytes.length && key.value.length === 32 && bytes.toString('base64') === encoded
}

/** Validate the complete public-key line owned by one generated access-key id. */
export function validateManagementAccessKey(line: string, id: string): void {
  if (!ID.test(id) || Buffer.byteLength(line, 'utf8') > 512) throw generationFailed()
  const match = LINE.exec(line)
  if (match === null || match[2] !== id || !validEd25519Blob(match[1]!)) throw generationFailed()
}

const SCRIPT_HEAD = [
  'LC_ALL=C; export LC_ALL; umask 077; cd "$HOME" || exit 1',
  'if [ "$dsh_install" = 1 ]; then [ ! -L .ssh ] || exit 1; [ -d .ssh ] || mkdir -m 700 .ssh || exit 1; else if [ ! -e .ssh ]; then IFS= read -r key; printf "%s\n" "dsh-access-key-ok"; exit 0; fi; [ ! -L .ssh ] && [ -d .ssh ] || exit 1; fi',
  'cd .ssh || exit 1',
  'locked=0; tmp=; trap \'[ -z "$tmp" ] || rm -f -- "$tmp"; [ "$locked" != 1 ] || rmdir .dsh-authorized-keys.lock\' EXIT',
  'trap \'exit 1\' HUP INT TERM',
  'for i in 1 2 3 4 5; do mkdir .dsh-authorized-keys.lock 2>/dev/null && locked=1 && break; [ "$i" != 5 ] || exit 1; sleep 1; done',
  '[ ! -L authorized_keys ] && { [ ! -e authorized_keys ] || { [ -f authorized_keys ] && [ ! -x authorized_keys ]; }; } || exit 1',
  'IFS= read -r key && [ -n "$key" ] || exit 1',
  'present=0',
  "if [ -f authorized_keys ]; then if [ -s authorized_keys ]; then [ \"$(tail -c 1 authorized_keys | od -An -t u1 | tr -d ' ')\" = \"10\" ] || exit 1; fi; if grep -Fxq -- \"$key\" authorized_keys 2>/dev/null; then present=1; else [ \"$?\" = 1 ] || exit 1; fi; fi",
  'if [ "$dsh_install" = 1 ] && [ "$present" = 1 ]; then printf "%s\n" "dsh-access-key-ok"; exit 0; fi',
  'if [ "$dsh_install" = 0 ] && { [ ! -f authorized_keys ] || [ "$present" = 0 ]; }; then printf "%s\n" "dsh-access-key-ok"; exit 0; fi',
  'tmp=$(mktemp .dsh-authorized-keys.XXXXXXXX) || exit 1',
  'chmod 600 "$tmp" || exit 1',
  'if [ -f authorized_keys ]; then DSH_EDIT_KEY="$key" awk \'$0 != ENVIRON["DSH_EDIT_KEY"]\' authorized_keys > "$tmp" || exit 1; fi',
].join('; ')

function editorScript(action: 'install' | 'remove'): string {
  const append = action === 'install' ? '; printf "%s\n" "$key" >> "$tmp" || exit 1' : ''
  return `dsh_install=${action === 'install' ? 1 : 0}; ${SCRIPT_HEAD}${append}; mv -f -- "$tmp" authorized_keys || exit 1; tmp=; printf "%s\n" "dsh-access-key-ok"`
}

function checkArgv(argv: readonly string[]): void {
  if (argv.length === 0 || argv.length > 128 || argv.some(part => typeof part !== 'string' || part.length === 0 || part.length > 4096 || /[\p{Cc}]/u.test(part))) throw generationFailed()
}

/** Edit exactly one own key line remotely. Any uncertain post-launch outcome is reconcile-required and is never retried here. */
export async function editManagementAccessKey(exec: ExecFile, argv: readonly string[], accessKey: { readonly id: string; readonly publicKey: string }, action: 'install' | 'remove'): Promise<void> {
  validateManagementAccessKey(accessKey.publicKey, accessKey.id)
  checkArgv(argv)
  try {
    const result = await exec('ssh', [...argv, editorScript(action)], {
      input: `${accessKey.publicKey}\n`,
      env: { LC_ALL: 'C' },
      timeoutMs: 30_000,
    })
    if (result.stdout !== ACK || result.stderr !== '') throw new Error('bad access-key acknowledgement')
  } catch (error) {
    if (error instanceof CredentialError || error instanceof ManifestError) throw error
    throw reconcileRequired()
  }
}
