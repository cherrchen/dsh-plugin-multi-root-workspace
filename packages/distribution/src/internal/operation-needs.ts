/** Private catalog row validation. Approval still belongs to the installation authority. */
import { createHash } from 'node:crypto'
import { canonicalJson } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { validateCondition, type CapabilityId, type CapabilityNeed, type Condition, type Fact } from '@dsh-plugin-multi-root-workspace/domain'

// Canonical records in capability-catalog.defaultRequirements. Optional
// effects must use their exact approved requirement if present.
const writeEffects = new Map([
  ['edit', 'e5edcdc71d58ce7bd273c5713c272a654820023388e16c065b633d25e36715d6'],
  ['apply_patch', 'c1c61f8708d5e881e77f41a37cedd14c03aedc38103f434ddff65325fdaa4de4'],
  ['delete', '4a91d235a29fec8428fd1fefc975f98dd670d2060b9854be7fd3a658eef3e079'],
  ['write.staging', '564233996af6c0fe393974a0abcf134b6ff752908712522a8e282212380a030b'],
  ['write.residue', 'f2582d59fef3f1bc00ce9b83abdd59e21e5c058443283af73a3529d6f66895d2'],
  ['write.exclusive', 'e680387ecffba60d4b8e20188e51cae3b2207f14466e0bda1f459ce2c949e2b9'],
])
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const keys = (row: object, fields: string) => Object.keys(row).sort().join(' ') === fields
function reject(): never { throw new Error('capability-evidence-invalid') }

// Private runtime minimums. The packed Host has no dependency on engineering
// scripts. The contract suite checks every entry against defaultRequirements().
type Dependency = readonly [when: Condition, required: readonly string[]]
type Minimum = Readonly<{
  contract: string
  scope: CapabilityNeed['denialScope']
  all: readonly string[]
  extra: readonly Dependency[]
}>
const minimums = new Map<string, Minimum>()
function register(
  names: string[], scope: Minimum['scope'], all: string[], extra: Dependency[] = [], contract = 'TGT-CAPABILITY',
) {
  for (const name of names) minimums.set(name, { contract, scope, all, extra })
}

function when(fact: Fact, equals: boolean, ...required: string[]): Dependency {
  return [{ fact, equals }, required]
}

const pinnedRoot = when('targets.pinned', true, 'identity.root')
const confirmation = when('targets.pinned', true, 'host.confirm')
register(['add', 'access'], 'root', ['host.confirm'], [pinnedRoot])
register(['restore', 'fork', 'migrate'], 'root', ['host.confirm', 'identity.root'])
register(['refresh', 'order'], 'root', [], [pinnedRoot])
register(['remove', 'revoke'], 'root', [])
register(['alias'], 'root', [], [confirmation])
register(['files', 'tree', 'search'], 'operation', ['files.local'])
register(['instructions'], 'operation', ['context.instructions'])
register(['skills'], 'operation', ['skills.route'])
register(['lsp'], 'operation', ['lsp.route'])

const scoped = when('session.workspaceWrite', true, 'grant.scoped')
const nativeCall = when('session.workspaceWrite', true, 'grant.scoped', 'admission.ordered.native', 'grant.native.call')
const capped = when('dispatch.known', false, 'grant.cap', 'grant.cap.unbound')
const full = ['grant.deny', 'grant.deny.full', 'home.protect', 'home.protect.full', 'approval.once']
const mutations = ['identity.root', 'fs.path', 'fs.managed.delta']
register(['write.overwrite'], 'root', [...mutations, 'fs.overwrite'])
register(['write.bound'], 'root', [...mutations, 'fs.bound'])
register(['move'], 'root', [...mutations, 'fs.move.paths'], [
  nativeCall, capped, when('session.workspaceWrite', false, 'grant.fixed', 'grant.fixed.readonly'),
  when('target.unrestricted', true, ...full),
  when('targets.pinned', true, 'fs.delete', 'fs.overwrite', 'fs.staging', 'fs.residue'),
])

const processCaps = ['process.confine', 'process.admit']
register(['bash', 'pwsh', 'run_code'], 'tool', processCaps, [
  nativeCall, capped, when('target.unrestricted', true, 'grant.fixed', ...full),
  when('run.covered', true, 'fs.managed.delta', 'pty.snapshot', 'ptc.snapshot', 'ptc.admit'),
])
register(['run_code.windows'], 'tool', [...processCaps, 'process.confine.extra'])
register(['terminal_open'], 'tool', [...processCaps, 'pty.snapshot'], [when('run.covered', true, 'pty.snapshot'), scoped, capped])
register(['terminal_send'], 'tool', ['pty.snapshot', 'pty.owner'], [capped])
register(['ptc.resubmit'], 'tool', ['ptc.snapshot', 'ptc.admit'], [scoped, capped, when('run.covered', true, 'ptc.snapshot')])

register(['remote_bash'], 'host', ['ssh.control', 'ssh.exec'], [], 'TGT-REMOTE')
register(['remote_bash.windows'], 'host', ['ssh.control', 'ssh.exec', 'ssh.windows'], [], 'TGT-REMOTE')
register(['remote_bash.wsl'], 'host', ['ssh.control', 'ssh.exec', 'ssh.wsl'], [], 'TGT-REMOTE')
register(['remote_copy'], 'host', ['ssh.control', 'ssh.copy'], [], 'TGT-REMOTE')
register(['remote_copy.windows'], 'host', ['ssh.control', 'ssh.copy', 'ssh.windows'], [], 'TGT-REMOTE')
for (const action of ['list', 'search', 'preview', 'download']) {
  register(['remote_' + action], 'operation', ['ssh.control', 'remote.' + action], [], 'TGT-REMOTE')
}
register(['worktree'], 'operation', ['worktree.proof'], [], 'TGT-WORKTREE')
register(['review'], 'operation', ['review.snapshot'], [], 'TGT-REVIEW')
register(['ops'], 'operation', ['ops.guard'], [], 'TGT-OPS')
register(['protect.transition'], 'session', ['session.full.veto'], [
  when('targets.pinned', true, 'grant.deny', 'home.protect'),
], 'TGT-LIFECYCLE')
register(['mode'], 'host', ['host.restart'], [confirmation], 'TGT-HOST')
register(['disable', 'uninstall'], 'host', ['host.cleanup'], [confirmation], 'TGT-DISTRIBUTION')

function checkMinimum(need: CapabilityNeed, minimum: Minimum) {
  const all = new Set<string>(need.all)
  if (need.contract !== minimum.contract || need.denialScope !== minimum.scope ||
    minimum.all.some(id => !all.has(id))) reject()
  // Equal canonical conditions may split a single obligation across records.
  const conditions = new Map<string, Set<string>>()
  for (const entry of need.extra) {
    const key = canonicalJson(entry.when)
    const required = conditions.get(key) ?? new Set<string>()
    for (const id of entry.require) required.add(id)
    conditions.set(key, required)
  }
  for (const [condition, required] of minimum.extra) {
    const installed = conditions.get(canonicalJson(condition))
    if (!installed || required.some(id => !installed.has(id))) reject()
  }
}

function freezeRequirement(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  for (const child of Object.values(value)) freezeRequirement(child)
  Object.freeze(value)
}

// Match the catalog schema before consulting its definition set, including
// unrecognized operations. A repeated ID in a single array is malformed.
const capabilityId = /^[a-z][a-z0-9]*([.][a-z][a-z0-9]*)+$/u
const retired = new Set([
  'admission.handoff', 'admission.reservation', 'grant.revocable', 'fs.pinned',
  'process.launch', 'ptc.submit', 'pty.submit', 'admission.current',
  'fs.publish', 'fs.move', 'process.start', 'pty.input', 'fs.object', 'fs.create',
  'fs.stage', 'fs.replace', 'fs.replace.entry', 'fs.unlink', 'fs.rename', 'fs.cleanup', 'fs.managed',
])

/** Keep every additional installed constraint. Unknown rows cannot create dispatch entries. */
export function checkedOperationNeeds(
  requirements: readonly CapabilityNeed[], defined: ReadonlySet<CapabilityId>,
): readonly CapabilityNeed[] {
  if (requirements.length === 0 || new Set(requirements.map(row => row.operation)).size !== requirements.length) reject()
  const validIds = (ids: readonly CapabilityId[]) => Array.isArray(ids) && new Set(ids).size === ids.length &&
    ids.every((id: CapabilityId) => typeof id === 'string' && capabilityId.test(id) && !retired.has(id) && defined.has(id))
  const selected: CapabilityNeed[] = []
  for (const need of requirements) {
    const pinned = writeEffects.get(need.operation)
    if (pinned && hash(canonicalJson(need)) !== pinned) reject()
    if (!keys(need, 'all contract denialScope extra operation') ||
      typeof need.operation !== 'string' || !need.operation.trim() || typeof need.contract !== 'string' || !need.contract.trim() ||
      !['root', 'tool', 'session', 'operation', 'host'].includes(need.denialScope) ||
      !validIds(need.all) || !Array.isArray(need.extra) ||
      need.extra.some(extra => !keys(extra, 'require when') || !validateCondition(extra.when).ok ||
        !validIds(extra.require) || !extra.require.length)) reject()
    const minimum = minimums.get(need.operation)
    if (minimum) checkMinimum(need, minimum)
    if (minimum || pinned || need.operation === 'write') selected.push(need)
  }
  // Pin the exact write obligations from capability-catalog.defaultRequirements.
  const write = requirements.find(row => row.operation === 'write')
  if (!write || hash(canonicalJson(write)) !== '8045943f333df3c3e6150df3a2845e375d2efb5ad0ce59d444892e855f70dc7e') reject()
  const snapshot = structuredClone(selected)
  freezeRequirement(snapshot)
  return snapshot
}
