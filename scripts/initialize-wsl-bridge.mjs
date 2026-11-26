#!/usr/bin/env node
/** Explicit one-shot WSL Bridge installer; no implicit install or fallback. */
import { initializeWslBridge, WslDeploymentError, WslRuntimeError } from '../lib/wsl-deployment.js'

const [distribution, node, ssh, npmCli, ...extra] = process.argv.slice(2)
if (distribution === undefined || node === undefined || ssh === undefined || npmCli === undefined || extra.length !== 0) {
  console.error('usage: node scripts/initialize-wsl-bridge.mjs <distribution> <linux-node> <linux-ssh> <linux-npm-cli-js>')
  process.exit(1)
}

try {
  const pin = await initializeWslBridge({ distribution, node, ssh, npmCli })
  process.stdout.write(`${JSON.stringify(pin)}\n`)
} catch (error) {
  if (error instanceof WslDeploymentError || error instanceof WslRuntimeError) console.error(error.code)
  else console.error('wsl-install-failed')
  process.exit(1)
}
