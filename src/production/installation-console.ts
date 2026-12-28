/**
 * Private operator console for the isolated management process. Re-exported
 * only by the installed private launcher — never a public package export,
 * loader row, argv flag or remote request. The calling management process
 * already owns the independently verified deployment approval; this module
 * creates no trust source and reads nothing from disk as authorization. One
 * bounded verb per invocation on a real TTY, no auto loop.
 */
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Hash, Id } from '@dsh-plugin-multi-root-workspace/application/ports'
import { readInstallationPlan, type SupervisorOptions } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { installedAuthority } from './installed-authority.ts'
import { profileDirectory } from './identity.ts'
import { installerDirectory } from './legacy-source.ts'
import { installationStatus } from './installation-status.ts'
import type { installProfile, openInstalledSupervisor } from './installer.ts'

type Supervisor = Awaited<ReturnType<typeof openInstalledSupervisor>>
type Session = ReturnType<Supervisor['start']>
type Verb = 'init' | 'migrate' | 'status' | 'recover' | 'activate'
type InstallKind = 'fresh' | 'legacy' | 'recover'
const VERBS: readonly Verb[] = ['init', 'migrate', 'status', 'recover', 'activate']

export type InstallationConsoleOptions = Readonly<{
  /** Approved Profile directory spelling; the console verifies it, never selects one. */
  dir: string
  legacyRoot: string
  host: SupervisorOptions['host']
  install: Hash
  signal: AbortSignal
  /** Original installer session; a legacy claim requires it to stay live. */
  sessionId?: string
  /** Deployment continuity latch supplied by the management process. */
  current(): boolean
  /** Verified private install entry; approval and old-writer checks stay inside. */
  installProfile(kind: InstallKind, operation?: Id): ReturnType<typeof installProfile>
  /** Verified cold-open entry; activation runs Native with no intent. */
  openSupervisor(): ReturnType<typeof openInstalledSupervisor>
}>

export type InstallationConsoleResult = Readonly<{
  verb?: Verb
  outcome: 'unavailable' | 'cancelled' | 'refused' | 'completed' | 'failed' |
    'activation-required' | 'receipt-failed' | 'outcome-unknown' | 'started' | 'cleanup-incomplete'
  /** Diagnostic word only; never authorization. */
  status?: string
  /** Live supervised session and supervisor handed to the deployment for lifetime ownership. */
  session?: Session
  /** On cleanup-incomplete the unclosed supervisor stays with the trusted owner. */
  supervisor?: Supervisor
}>

// Neutral LC-1 disclosure, same wording as the management-process confirmations.
const lc1Notice = '本 Host 保护未生效或被宿主强制全部撤除后，独立原生 Full 可能写入仍登记为只读的目录，其他 Host 的保护不变。' +
  '已准入操作可稍后完成，已启动进程和旧终端后续命令保留原权限，回收需结束或重建。'

// Fixed bounded outcome text. No internal error detail ever reaches the TTY,
// and a missing or failed receipt is never reported as an installed migration.
const LINES: Record<InstallationConsoleResult['outcome'], string> = {
  'unavailable': '不可用：需要真实终端且安装上下文空闲，未选择权限。',
  'cancelled': '已取消。',
  'refused': '已拒绝：前置条件不满足。',
  'completed': '完成。',
  'failed': '失败。',
  'activation-required': '安装流程已完成，尚未激活；请在新的管理进程中使用 activate。',
  'receipt-failed': '封存回执失败；不得重试。',
  'outcome-unknown': '迁移结果未知：核对原封存回执，不得重试。',
  'started': '受管冷启动已就绪；生命周期由部署方持有。',
  'cleanup-incomplete': '启动失败且监督器清理未完成；句柄已交还部署方。',
}

/** Emit the bounded result once on the terminal; output errors never drop handles. */
function report(result: InstallationConsoleResult): InstallationConsoleResult {
  try {
    process.stderr.write(`installation-console ${result.verb ?? '-'} ${result.outcome}` +
      `${result.status === undefined ? '' : ` ${result.status}`}：${LINES[result.outcome]}\n`)
  } catch { /* Best-effort feedback only. */ }
  return result
}

/** One bounded TTY prompt. Released before any later independent confirmation. */
async function ask(question: string, signal: AbortSignal): Promise<string | undefined> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  prompt.once('SIGINT', cancel)
  prompt.once('close', cancel)
  try {
    const answer = await prompt.question(question, { signal: AbortSignal.any([signal, controller.signal]) })
    return !signal.aborted && !controller.signal.aborted ? answer : undefined
  } catch { return undefined }
  finally { prompt.close() }
}

/** Settle arbitrary work including synchronous throws; never propagate detail. */
async function settled<T>(work: () => Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false }> {
  try { return { ok: true, value: await work() } } catch { return { ok: false } }
}

export async function runInstallationConsole(ctx: Context, options: InstallationConsoleOptions): Promise<InstallationConsoleResult> {
  const { signal } = options
  const session = () => options.sessionId === undefined ? undefined
    : ctx.get('sessions')?.get(options.sessionId as never)
  // Capture the original Session object before any operator prompt. The Host
  // may re-enter the same object after disposal, so the session/disposed event
  // — not map identity alone — decides liveness for migrate and recover.
  const original = session()
  let ended = false
  const stop = original !== undefined && typeof ctx.on === 'function'
    ? ctx.on('session/disposed', (old: unknown) => { if (old === original) ended = true }, { global: true })
    : undefined
  const sessionLost = () => !original || ended || session() !== original
  try {
    return report(await runOnce(ctx, options, signal, sessionLost))
  } catch {
    return report({ outcome: 'failed' })
  } finally {
    // A throwing listener disposal must never lose an already computed result
    // or the session/supervisor handles riding on it.
    try { stop?.() } catch { /* disposal is best-effort */ }
  }
}

async function runOnce(ctx: Context, options: InstallationConsoleOptions, signal: AbortSignal,
  sessionLost: () => boolean): Promise<InstallationConsoleResult> {
  // Fail closed before any verb: no staged Authority, no Registry row, the
  // compatibility gate present, the exact approved Profile and unchanged
  // deployment continuity. This precondition stays unselected.
  const idle = () => {
    try {
      return !signal.aborted && options.current() && installedAuthority(ctx) === undefined &&
        ctx.get('multiRootRegistry') === undefined && !!ctx.get('multiRootCompat') &&
        profileDirectory(ctx) === options.dir
    } catch { return false }
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY || !idle()) return { outcome: 'unavailable' }
  const answer = (await ask(JSON.stringify({ action: 'installation-console', verbs: VERBS }) +
    '\n选择一项操作（init/migrate/status/recover/activate），其他输入取消。\n> ', signal))?.trim()
  if (!VERBS.includes(answer as Verb)) return { outcome: 'cancelled' }
  const verb = answer as Verb
  if (!idle()) return { verb, outcome: 'refused' }

  // Postcondition for a successful delegation: installProfile's finally
  // disposes the staged Authority, deliberately leaving the retired startup in
  // the WeakMap. Success therefore requires the exact consumed+retired startup
  // with no host — never an absent startup — still matching the reservation.
  const deployed = (value: unknown, kind: InstallKind, operation?: Id) => {
    try {
      const startup = installedAuthority(ctx)
      const launch = startup?.launch
      const installation = launch?.installation
      const reservation = (value as { reservation?: { profile?: { id?: unknown; store?: unknown }; operation?: unknown } })
        ?.reservation
      return !signal.aborted && options.current() && !!ctx.get('multiRootCompat') &&
        ctx.get('multiRootRegistry') === undefined && profileDirectory(ctx) === options.dir &&
        !!startup && startup.retired === true && startup.consumed === true && startup.host === undefined &&
        launch?.install === options.install && typeof reservation?.profile?.id === 'string' &&
        launch?.profile?.id === reservation.profile.id && launch?.profile?.store === reservation.profile?.store &&
        (kind === 'recover'
          ? ['fresh', 'legacy'].includes(String(installation?.kind)) && reservation.operation === operation
          : installation?.kind === kind)
    } catch { return false }
  }
  const install = async (kind: InstallKind, operation?: Id): Promise<InstallationConsoleResult> => {
    // A legacy claim keeps requiring the original live matching Session. A
    // fresh recovery carries no session requirement; a recover only binds the
    // session when one was pinned by the management process. Loss before
    // delegation refuses without invoking the installer; loss afterwards is
    // reported without ever restarting the attempt.
    const guarded = kind === 'legacy' || (kind === 'recover' && options.sessionId !== undefined)
    if (guarded && sessionLost()) return { verb, outcome: 'refused' }
    const result = await settled(() => options.installProfile(kind, operation))
    if (!result.ok || !deployed(result.value, kind, operation) || (guarded && sessionLost())) {
      return { verb, outcome: 'failed' }
    }
    // The staged startup's installation kind — not a missing receipt — decides
    // whether a receipt was expected. A legacy receipt reporting
    // outcome-unknown stays distinguishable from an explicit refusal.
    const legacy = installedAuthority(ctx)?.launch?.installation?.kind === 'legacy'
    const receipt = (result.value as { receipt?: { ok?: boolean; error?: { code?: string } } } | undefined)?.receipt
    const outcome = receipt === undefined ? (legacy ? 'outcome-unknown' : 'activation-required')
      : receipt.ok === true ? 'activation-required'
      : receipt.error?.code === 'outcome-unknown' ? 'outcome-unknown' : 'receipt-failed'
    return { verb, outcome }
  }
  switch (verb) {
    case 'status': {
      const status = installationStatus(ctx)
      return idle() ? { verb, outcome: 'completed', status } : { verb, outcome: 'refused' }
    }
    case 'init': return install('fresh')
    case 'migrate': return install('legacy')
    case 'recover': {
      // The original operation comes only from the pinned installation
      // journal, never from the operator. The verified recover checks run
      // inside installProfile itself.
      let operation: Id
      try {
        operation = readInstallationPlan(installerDirectory(options.legacyRoot)).reservation.operation
      } catch { return { verb, outcome: 'refused' } }
      if (typeof operation !== 'string' || !operation || !idle()) return { verb, outcome: 'refused' }
      return install('recover', operation)
    }
    case 'activate': {
      const code = randomUUID().slice(0, 8)
      const approved = await ask(JSON.stringify({
        action: 'activate', host: options.host, install: options.install, mode: 'native', notice: lc1Notice,
      }) + `\n确认受管冷启动请输入 ${code}，其他输入取消。\n> `, signal)
      if (approved !== code || !idle()) return { verb, outcome: 'cancelled' }
      const opened = await settled(() => options.openSupervisor())
      if (!opened.ok || !opened.value) return { verb, outcome: 'failed' }
      const supervisor = opened.value
      // A close failure is never swallowed: the unclosed supervisor returns to
      // the trusted owner as cleanup-incomplete instead of a plain failure.
      const giveUp = async (): Promise<InstallationConsoleResult> => {
        try {
          await supervisor.close()
          return { verb, outcome: 'failed' }
        } catch { return { verb, outcome: 'cleanup-incomplete', supervisor } }
      }
      if (!idle()) return giveUp()
      const started = await settled(async () => {
        const session = supervisor.start()
        return await session.ready === true ? session : undefined
      })
      if (!started.ok || !started.value || !idle()) return giveUp()
      // The live supervisor stays with the original deployment for lifetime
      // ownership; it is never closed on the console's behalf.
      return { verb, outcome: 'started', session: started.value, supervisor }
    }
  }
  return { verb, outcome: 'failed' }
}
