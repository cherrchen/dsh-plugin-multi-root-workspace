// Keep raw PTY data in memory. Emit only fixed flags, including missing evidence.
import { readFileSync } from 'node:fs'
import { renderTerminalScreen, commandReplyDelta, rootsReportSignature } from '../../../scripts/lib/certification-drivers/tui.mjs'

const input = readFileSync(0)
const commands = ['/workspace-folders-status', '/workspace-folders list']
const output = JSON.parse(process.argv[2]).map((bounds, i) => {
  const [before, typed, after] = bounds.map(end => renderTerminalScreen(input.subarray(0, end).toString()))
  const command = commands[i]
  const reply = commandReplyDelta(before, typed, after, command)
  const status = 'installation-status: initialization-required'
  const labels = ['No API key', 'no API key for provider route', 'API key', 'No model', 'unknown command',
    'not available', 'Error', 'command not found', 'not configured', 'Check additional-root installation',
    'Unknown commands', 'not set', 'provider', 'DeepSeek', 'failed', 'credentials', 'not supported',
    'No legacy documents', 'unavailable', 'permission denied', 'installation-status', 'missing']
  return {
    typed: typed.includes(command), echo: after.includes(command),
    bound: Boolean(reply), status: reply.includes(status), report: rootsReportSignature(reply) !== undefined,
    visibleStatus: after.includes(status), visibleReport: rootsReportSignature(after) !== undefined,
    menu: typed.includes('Check additional-root installation'),
    signals: labels.filter(s => after.toLowerCase().includes(s.toLowerCase())),
  }
})
console.log(JSON.stringify(output))
