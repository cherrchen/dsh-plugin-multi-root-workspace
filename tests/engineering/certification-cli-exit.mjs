// Negative driver tests only. Exercise actual child exits after a structured reply.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function commandExitFixture(cli, name, phase, answer, code) {
  writeFileSync(join(dirname(cli), 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  const boot = join(dirname(cli), 'node_modules', '@deepseek-ai', 'dsh-app-boot')
  mkdirSync(boot, { recursive: true })
  writeFileSync(join(boot, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
  writeFileSync(join(boot, 'index.js'), `
    import { lstatSync, realpathSync } from 'node:fs'
    import { join } from 'node:path'
    export function loadProfile() { return { dir: process.env.DSH_HOME, layers: [] } }
    export function healProfilesModuleFallback() {}
    export function boot() {
      const control = lstatSync(join(process.env.DSH_HOME, 'storages'), { throwIfNoEntry: false })?.isFile() === true
      const target = control === ${phase === 'control'}
      if (target) process.exitCode = ${code}
      return {
        agents: { create: ({ meta }) => ({ agent: meta, dispose() {} }) },
        commands: { execute(agent, line) {
          if (line !== '/workspace-folders list') return
          if (target && '${answer}' === 'absent') return
          if (target && '${answer}' === 'error') return { kind: 'error', text: 'Error: synthetic-exit-canary' }
          const title = target && '${answer}' === 'localized' ? '工作区根目录: ' :
            'Workspace root (primary; access follows the current sandbox mode): '
          return { kind: 'success', text: title +
            realpathSync.native(agent.cwd) + '\\nNo additional roots. Add one with /workspace-folders add <absolute path>.' }
        } },
      }
    }
  `)
  writeFileSync(cli, `
    const name = ${JSON.stringify(name)}
    if (process.argv.includes('add')) {
      console.log(process.cwd())
      console.error('synthetic-install-canary', process.argv.at(-1))
    }
    if (process.argv.includes('--version')) console.log('0.2.2-rc.5')
    if (process.argv.includes('--dump-config')) console.log(JSON.stringify([
      { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox' },
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' },
      { id: 'multi-root-compat', name: name + '/compat' },
      { id: 'multi-root-client', name },
      { id: 'multi-root-auto-review', name: name + '/auto-review', disabled: true, required: true },
    ]))
  `)
}
