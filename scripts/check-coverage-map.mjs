#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { analyzeCoverageMap, reportCoverageMap } from './lib/coverage-map.mjs'

if (process.argv[1] !== undefined && import.meta.url === new URL(import.meta.url).href && process.argv[1] === fileURLToPath(import.meta.url)) {
  const analysis = analyzeCoverageMap()
  if (process.argv.includes('--json')) console.log(JSON.stringify(analysis, null, 2))
  else if (!reportCoverageMap(analysis)) process.exitCode = 1
}
