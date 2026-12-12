import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [pkg, home, name] = process.argv.slice(2)
process.env.DSH_HOME = home
const { core } = await import(pathToFileURL(join(pkg, 'lib', 'stage5c2', 'core-api.js')).href)
mkdirSync(join(home, 'profiles', name), { recursive: true, mode: 0o700 })
const ctx = core.context.createHostContext({ home, profileName: name })
let result
try { result = { ok: true, value: core.identity.initializeProfile(ctx) } } catch (error) { result = { ok: false, code: error?.code ?? null, message: String(error?.message ?? error) } }
process.stdout.write(JSON.stringify(result) + '\n')
