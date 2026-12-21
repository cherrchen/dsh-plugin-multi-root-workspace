// Re-run the accepted stage without treating it as the current candidate.
import { readFileSync } from 'node:fs'
import { executeDueAssertions, executeRuntimeObligations, validateStageExit } from '../../lib/acceptance-migration.mjs'

const stage = 'S6-5'
const { stagePlan } = JSON.parse(readFileSync('scripts/acceptance/stage-6.json', 'utf8'))
const accepted = stagePlan.accepted[stage]
const registration = validateStageExit({ stagePlan, stage })
if (!accepted || registration.errors.length) {
  throw new Error('Invalid S6-5 acceptance registration: ' + registration.errors.join('\n'))
}
const shared = executeDueAssertions(process.cwd(), { stage })
const runtime = executeRuntimeObligations(process.cwd(), { stage })
const observations = stagePlan.stages[stage].nativeObservations.filter(row => row.platforms.includes(process.platform))
const passed = shared.executed && !shared.errors.length && shared.passed === shared.total && shared.total >= 62 &&
  runtime.executed && !runtime.errors.length && runtime.passed === runtime.total && runtime.total >= 8 &&
  runtime.passedTests === runtime.tests && runtime.tests >= 35 && observations.length >= 5
console.log(JSON.stringify({
  stage, accepted, mode: 'daily-regression', status: passed ? 'PASS' : 'FAIL',
  shared, runtime, observations, certification: false,
}, null, 2))
if (!passed) process.exitCode = 1
