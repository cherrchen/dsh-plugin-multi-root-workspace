/**
 * Production artifact isolation audit (ADR-0073 / ACC-ART-008 / ACC-ENG-003).
 *
 * Reads a real packed tarball with the bounded tar reader, parses every
 * executable file with the TypeScript AST and cross-checks the result against
 * the build metafiles emitted by tsdown. The gate never relies on comments or
 * raw text search: identifiers, string literals, property keys, module
 * specifiers, environment reads and dynamic evaluation sites are inspected as
 * AST nodes, and every finding carries the concrete packed file and line.
 *
 * @module scripts/lib/production-isolation
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { computeMetafileDigest, METAFILE_FACES } from './build-metafile.mjs'
import { launcher } from './managed-installation.mjs'
import { openTarGz } from './tar.mjs'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

export const SCOPED_PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'
export const ALIAS_PACKAGE_NAME = 'dsh-plugin-multi-root-workspace'

/** Faces every production build must emit under `.engineering/metafile/`. */
export const REQUIRED_METAFILE_FACES = METAFILE_FACES

/**
 * Approved production environment readers. Derived from the shipped
 * diagnostics/overrides plus the host/subprocess environment vocabulary the
 * product must interoperate with (see ACC-ART-008 and ADR-0073). Anything else
 * — especially test/fault/bypass/hook/debug switches — is rejected.
 */
export const ENV_ALLOWLIST = Object.freeze([
  'ComSpec',
  'DISPLAY',
  'DSH_DESKTOP_NODE_EXECUTABLE',
  'DSH_HOME',
  'DSH_KOFFI_PATH',
  'DSH_MULTI_ROOT_COMPAT',
  'DSH_SSH_SECRET_FILE',
  'DSH_SUBPROCESS_CONTROL',
  'HOME',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PATH',
  'ProgramData',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'SystemRoot',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'WINDIR',
  'WSL_DISTRO_NAME',
])
const ENV_ALLOWLIST_SET = new Set(ENV_ALLOWLIST)
const FORBIDDEN_ENV_NAME = /(?:test|fault|bypass|hook|debug|backdoor|pause|skip)/iu

/** Only these export conditions are part of the frozen distribution contract. */
const ALLOWED_EXPORT_CONDITIONS = new Set(['types', 'import', 'default'])

/** Modules that must always be reachable from a declared production entry. */
const STANDALONE_RUNTIME_ENTRIES = Object.freeze([
  'lib/install-ssh-deps.js',
  'lib/wsl-deployment.js',
  'lib/wsl-bridge.js',
  'lib/windows-runner.js',
  'lib/auto-review-current.js',
  'lib/auto-review-legacy.js',
  'scripts/initialize-wsl-bridge.mjs',
  'scripts/install-ssh-deps.mjs',
  'runtime/wsl-bridge/bootstrap.cjs',
])

// The per-release Auto Review fork entries are standalone lazy bundles: they
// are only loaded through the computed gated import, and check-pack already
// exempts exactly these two files from the optional-peer static-import rule.
const REVIEW_FORK_BUNDLES = new Set(['lib/auto-review-current.js', 'lib/auto-review-legacy.js'])
const SSH_PACKAGE = /^@deepseek-ai\/dsh-(?:ssh|fs-ssh|sandbox-ssh|subprocess-ssh)(?:\/|$)/u

const EXECUTABLE_LIB_FILE = /^(?:lib|scripts|runtime)\/.*\.(?:js|cjs|mjs)$/u
const FORBIDDEN_SEGMENTS = new Set([
  'test', 'tests', '__tests__', 'fixture', 'fixtures', '__fixtures__',
  'testhook', 'testhooks', 'test-hook', 'test-hooks', 'experimental', 'experiments',
  'test-only', 'testonly',
])
const TEST_FILE_PATTERN = /^(?:testhooks?|test[-_]?hooks?|test[-_]hook)(?:\.[^.]+)*$|\.(?:spec|test|fixture)\.[cm]?[jt]sx?$|^test[-_].*\.[cm]?[jt]sx?$/iu
const SOURCE_MAP_URL = /^[ \t]*(?:\/\/[#@]\s*sourceMappingURL=|\/\*[#@]?\s*sourceMappingURL=)/mu

/** Hidden hook / bypass / fault switch vocabulary, matched on AST nodes only. */
const HOOK_PATTERNS = Object.freeze([
  { label: 'test-hook', pattern: /(?:^|[^A-Za-z0-9])test[-_ ]?hooks?(?:$|[^A-Za-z0-9])/iu },
  { label: 'test-only', pattern: /(?:^|[^A-Za-z0-9])test[-_ ]?only(?:$|[^A-Za-z0-9])/iu },
  { label: 'fault-injection', pattern: /(?:fault[-_ ]?inject|inject[-_ ]?fault)/iu },
  { label: 'authorization-bypass', pattern: /(?:bypass[-_ ]?(?:auth|authorization|permission|approval)|(?:auth|authorization|permission|approval)[-_ ]?bypass|skip[-_ ]?(?:auth|authorization|permission|approval)|disable[-_ ]?(?:auth|authorization|permission|approval))/iu },
  { label: 'transaction-pause', pattern: /(?:pause[-_ ]?transaction|transaction[-_ ]?pause|paused[-_ ]?transaction|pause[-_ ]?hook)/iu },
  { label: 'takeover-barrier', pattern: /(?:takeover[-_ ]?barrier|barrier[-_ ]?takeover)/iu },
  { label: 'debug-hook', pattern: /(?:debug[-_ ]?hook|debug[-_ ]?route|backdoor)/iu },
  { label: 'experimental-hook', pattern: /(?:experimental[-_ ]?hook)/iu },
])

/**
 * Dynamic import expressions that are explicitly attributable and safe in the
 * shipped production graph:
 * - per-release Auto Review fork entries (`AUTO_REVIEW_IMPLEMENTATIONS`);
 * - host-anchored optional SSH protocol/schema and koffi/native resolution;
 * - the injected host-SSH importer callback.
 * Every other computed specifier is rejected with its concrete file and line.
 */
const APPROVED_PATH_TO_FILE_URL_EXPRESSIONS = new Set([
  'pathToFileURL(candidate.entry).href',
  'pathToFileURL(esm).href',
  'pathToFileURL(protocolEntry).href',
  'pathToFileURL(protocolEntry.value).href',
  'pathToFileURL(schemasEntry).href',
  'pathToFileURL(schemasEntry.value).href',
  'pathToFileURL(fromAcl.resolve("@deepseek-ai/dsh-win32-process")).href',
  'pathToFileURL(fromAcl.resolve("koffi")).href',
  'pathToFileURL(aclEntry).href',
])
const APPROVED_REVIEW_FORK_EXPRESSION = 'new URL(AUTO_REVIEW_IMPLEMENTATIONS[baseline], import.meta.url).href'

const TIMESTAMP_KEYS = new Set(['createdat', 'timestamp', 'builtat', 'updatedat', 'mtime'])
const TEST_ROOTS_EXCLUDED = Object.freeze([
  'tests/**', '**/*.spec.*', '**/*.test.*', '**/testhooks*', '**/fixtures/**',
  '**/__tests__/**', '**/experimental/**',
])
const PRODUCTION_SOURCE_ROOTS = Object.freeze(['src/**', 'packages/*/src/**'])

function sortStrings(values) {
  return [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function toPosix(path) {
  return path.replace(/\\/gu, '/')
}

/** Classify a packed/metafile path as forbidden sourcemap or test-only path. */
export function classifyForbiddenPath(path) {
  const rel = toPosix(String(path)).replace(/^package\//u, '').replace(/^\.\//u, '')
  if (rel.endsWith('.map')) return { reason: 'sourcemap files are not allowed', test: false, sourceMap: true }
  const segments = rel.split('/').filter(part => part !== '')
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) {
      const base = segments[segments.length - 1] ?? segment
      if (segment.toLowerCase() === 'experimental' || segment.toLowerCase() === 'experiments') {
        return { reason: `experimental path segment "${segment}" is not allowed`, test: true, sourceMap: false }
      }
      return { reason: `test/fixture path segment "${segment}" is not allowed in ${base}`, test: true, sourceMap: false }
    }
  }
  const base = segments[segments.length - 1] ?? rel
  if (TEST_FILE_PATTERN.test(base)) return { reason: `test-only file "${base}" is not allowed`, test: true, sourceMap: false }
  return undefined
}

function isReviewForkFile(file) {
  return REVIEW_FORK_BUNDLES.has(file)
}

function isWslBridgeFile(file) {
  return /^lib\/wsl-bridge(?:-[^/]+)?\.js$/u.test(file)
}

function matchesOptionalPeer(specifier, optionalPeers) {
  for (const peer of optionalPeers) {
    if (specifier === peer || specifier.startsWith(`${peer}/`)) return peer
  }
  return undefined
}

function normalizeExpression(text) {
  return text.replace(/\s+/gu, ' ').trim()
}

function isStringLiteralValue(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
}

/**
 * Analyze one executable JavaScript source file with the TypeScript AST.
 * Comments are invisible to the AST; identifiers, string literals, template
 * chunks, property keys and call expressions are inspected as executable
 * code.
 *
 * @param source - JavaScript text.
 * @param options - `{ file, optionalPeers }`.
 * @returns findings and extracted facts.
 */
export function analyzeExecutableSource(source, { file = 'lib/index.js', optionalPeers = [] } = {}) {
  if (file.endsWith('.json')) {
    const failures = []
    const hookFindings = []
    let parsed
    try {
      parsed = JSON.parse(source)
    } catch (error) {
      failures.push(`${file}: packed JSON is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
      return {
        file, staticImports: [], dynamicImports: [], evaluations: [], envAccesses: [], envViolations: [],
        envNames: [], hookFindings, sourceMapComments: [], relativeSpecifiers: [], approvedEdges: [], failures,
      }
    }
    const scan = (value, pointer) => {
      if (typeof value === 'string') {
        for (const { label, pattern } of HOOK_PATTERNS) {
          if (!pattern.test(value)) continue
          const text = value.length > 120 ? `${value.slice(0, 117)}...` : value
          hookFindings.push({ label, kind: 'packed-data', text, file, line: 1 })
          failures.push(`${file}: hidden ${label} packed-data string at ${pointer} "${text}" is not allowed`)
          break
        }
        return
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => scan(item, `${pointer}[${index}]`))
        return
      }
      if (value === null || typeof value !== 'object') return
      for (const [key, nested] of Object.entries(value)) {
        for (const { label, pattern } of HOOK_PATTERNS) {
          if (!pattern.test(key)) continue
          hookFindings.push({ label, kind: 'packed-data-key', text: key, file, line: 1 })
          failures.push(`${file}: hidden ${label} packed-data key at ${pointer} "${key}" is not allowed`)
          break
        }
        scan(nested, `${pointer}.${key}`)
      }
    }
    scan(parsed, '$')
    return {
      file, staticImports: [], dynamicImports: [], evaluations: [], envAccesses: [], envViolations: [],
      envNames: [], hookFindings, sourceMapComments: [], relativeSpecifiers: [], approvedEdges: [], failures,
    }
  }
  const peers = optionalPeers instanceof Set ? optionalPeers : new Set(optionalPeers)
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const failures = []
  const envAccesses = []
  const envViolations = []
  const hookFindings = []
  const dynamicImports = []
  const evaluations = []
  const relativeSpecifiers = []
  const approvedEdges = []
  const sourceMapComments = []
  const staticImports = []
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const pushFailure = (message) => { if (!failures.includes(message)) failures.push(message) }

  if (SOURCE_MAP_URL.test(source)) {
    sourceMapComments.push(file)
    pushFailure(`${file}: sourceMappingURL comment is not allowed`)
  }

  const directEnvText = node => normalizeExpression(node.getText(sf))
  const isDirectEnvReference = (node) => {
    if (node === undefined || node === null) return false
    const text = directEnvText(node)
    return text === 'process.env' || text === 'import.meta.env'
  }
  const envAliases = new Set()
  const collectAliases = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined && isDirectEnvReference(node.initializer)
      && ts.isIdentifier(node.name)) {
      envAliases.add(node.name.text)
    }
    if (ts.isParameter(node) && node.initializer !== undefined && isDirectEnvReference(node.initializer)
      && ts.isIdentifier(node.name)) {
      envAliases.add(node.name.text)
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && isDirectEnvReference(node.right) && ts.isIdentifier(node.left)) {
      envAliases.add(node.left.text)
    }
    ts.forEachChild(node, collectAliases)
  }
  ts.forEachChild(sf, collectAliases)
  const isEnvReference = (node) => {
    if (node === undefined || node === null) return false
    if (ts.isIdentifier(node) && envAliases.has(node.text)) return true
    return isDirectEnvReference(node)
  }

  const recordEnv = (name, node) => {
    envAccesses.push({ name, file, line: lineOf(node) })
  }
  const recordEnvViolation = (expression, node) => {
    envViolations.push({ expression, file, line: lineOf(node) })
  }
  const checkHook = (text, kind, node) => {
    if (typeof text !== 'string' || text === '') return
    for (const { label, pattern } of HOOK_PATTERNS) {
      if (pattern.test(text)) {
        hookFindings.push({ label, kind, text: text.length > 120 ? `${text.slice(0, 117)}...` : text, file, line: lineOf(node) })
        return
      }
    }
  }

  const classifyDynamicImport = (arg, ancestors, node) => {
    if (arg === undefined) return { approved: false }
    const expression = normalizeExpression(arg.getText(sf))
    if (expression === APPROVED_REVIEW_FORK_EXPRESSION) {
      return {
        approved: true,
        reason: 'review-fork-baseline',
        targets: ['lib/auto-review-current.js', 'lib/auto-review-legacy.js'],
      }
    }
    if (file === 'runtime/wsl-bridge/bootstrap.cjs' && expression === 'pathToFileURL(entry).href') {
      return { approved: true, reason: 'wsl-bridge-bootstrap-entry' }
    }
    if (APPROVED_PATH_TO_FILE_URL_EXPRESSIONS.has(expression)) {
      return { approved: true, reason: 'host-anchored-optional-module' }
    }
    if (expression === 'url') {
      const arrow = ancestors[ancestors.length - 1]
      const parameter = ancestors[ancestors.length - 2]
      const fn = ancestors[ancestors.length - 3]
      if (arrow !== undefined && ts.isArrowFunction(arrow) && arrow.parameters.length === 1
        && ts.isIdentifier(arrow.parameters[0].name) && arrow.parameters[0].name.text === 'url'
        && arrow.body === node
        && parameter !== undefined && ts.isParameter(parameter) && ts.isIdentifier(parameter.name)
        && parameter.name.text === 'importer'
        && fn !== undefined && ts.isFunctionDeclaration(fn) && fn.name?.text === 'loadHostSshPackages') {
        return { approved: true, reason: 'host-ssh-importer-callback' }
      }
    }
    return { approved: false }
  }

  const checkStaticLikeSpecifier = (specifier, kind, node) => {
    if (typeof specifier !== 'string') return
    if (SSH_PACKAGE.test(specifier)) {
      // Documented WSL bridge exception: only the bundled SSH protocol module
      // is allowed in the bridge face; every other SSH static edge is refused.
      if (isWslBridgeFile(file) && specifier === '@deepseek-ai/dsh-ssh/protocol') return
      pushFailure(`${file}:${lineOf(node)}: static ${kind} of SSH package ${specifier} is not allowed`)
      return
    }
    const peer = matchesOptionalPeer(specifier, peers)
    if (peer !== undefined && !isReviewForkFile(file)) {
      pushFailure(`${file}:${lineOf(node)}: static ${kind} of optional peer ${specifier} is not allowed`)
    }
  }

  const visit = (node, ancestors) => {
    if (ts.isIdentifier(node)) checkHook(node.text, 'identifier', node)
    else if (ts.isStringLiteralLike(node)) checkHook(node.text, 'string', node)
    else if (typeof ts.isTemplateHead === 'function' && ts.isTemplateHead(node)) checkHook(node.text, 'template', node)
    else if (typeof ts.isTemplateMiddle === 'function' && ts.isTemplateMiddle(node)) checkHook(node.text, 'template', node)
    else if (typeof ts.isTemplateTail === 'function' && ts.isTemplateTail(node)) checkHook(node.text, 'template', node)

    if (ts.isImportDeclaration(node) && isStringLiteralValue(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      staticImports.push({ specifier, file, line: lineOf(node) })
      checkStaticLikeSpecifier(specifier, 'import', node)
      if (specifier.startsWith('.')) relativeSpecifiers.push({ kind: 'static import', specifier, file, line: lineOf(node) })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && isStringLiteralValue(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      staticImports.push({ specifier, file, line: lineOf(node) })
      checkStaticLikeSpecifier(specifier, 'export', node)
      if (specifier.startsWith('.')) relativeSpecifiers.push({ kind: 'static export', specifier, file, line: lineOf(node) })
    }

    if (ts.isPropertyAccessExpression(node) && isEnvReference(node.expression)) {
      recordEnv(node.name.text, node)
    } else if (ts.isElementAccessExpression(node) && isEnvReference(node.expression)) {
      const argument = node.argumentExpression
      if (argument !== undefined && isStringLiteralValue(argument)) recordEnv(argument.text, node)
      else recordEnvViolation(argument === undefined ? '' : normalizeExpression(argument.getText(sf)), node)
    }
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined && isEnvReference(node.initializer)
      && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        if (element.dotDotDotToken !== undefined) {
          recordEnvViolation('...rest', element)
          continue
        }
        if (element.name !== undefined && ts.isIdentifier(element.name)) {
          let name = element.name.text
          if (element.propertyName !== undefined) {
            if (ts.isIdentifier(element.propertyName) || isStringLiteralValue(element.propertyName)) name = element.propertyName.text
            else { recordEnvViolation(normalizeExpression(element.propertyName.getText(sf)), element); continue }
          }
          recordEnv(name, element)
        } else recordEnvViolation(normalizeExpression(element.getText(sf)), element)
      }
    }

    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0]
      if (arg !== undefined && isStringLiteralValue(arg)) {
        const specifier = arg.text
        dynamicImports.push({ file, line: lineOf(node), kind: 'dynamic import', specifier, approved: true })
        if (specifier.startsWith('.')) relativeSpecifiers.push({ kind: 'dynamic import', specifier, file, line: lineOf(node) })
      } else {
        const approval = classifyDynamicImport(arg, ancestors, node)
        const expression = arg === undefined ? '()' : normalizeExpression(arg.getText(sf))
        dynamicImports.push({
          file, line: lineOf(node), kind: 'dynamic import', expression, approved: approval.approved,
          ...(approval.reason === undefined ? {} : { reason: approval.reason }),
        })
        if (!approval.approved) {
          pushFailure(`${file}:${lineOf(node)}: non-literal dynamic import(${expression}) is not an approved target`)
        }
        if (approval.targets !== undefined) {
          for (const target of approval.targets) approvedEdges.push({ file, line: lineOf(node), target, reason: approval.reason })
        }
      }
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const arg = node.arguments[0]
      if (arg !== undefined && isStringLiteralValue(arg)) {
        const specifier = arg.text
        dynamicImports.push({ file, line: lineOf(node), kind: 'require', specifier, approved: true })
        checkStaticLikeSpecifier(specifier, 'require', node)
        if (specifier.startsWith('.')) relativeSpecifiers.push({ kind: 'require', specifier, file, line: lineOf(node) })
      } else {
        const expression = arg === undefined ? '()' : normalizeExpression(arg.getText(sf))
        const approved = expression === 'payload.native'
        dynamicImports.push({
          file, line: lineOf(node), kind: 'require', expression, approved,
          ...(approved ? { reason: 'optional-native-addon' } : {}),
        })
        if (!approved) pushFailure(`${file}:${lineOf(node)}: non-literal require(${expression}) is not an approved target`)
      }
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
      const expression = normalizeExpression(node.getText(sf)).slice(0, 120)
      evaluations.push({ file, line: lineOf(node), kind: 'eval', expression, approved: false })
      pushFailure(`${file}:${lineOf(node)}: dynamic evaluation ${expression} is not allowed`)
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      const args = node.arguments ?? []
      const approved = args.length === 1 && isStringLiteralValue(args[0]) && args[0].text === ''
      const expression = normalizeExpression(node.getText(sf)).slice(0, 120)
      evaluations.push({
        file, line: lineOf(node), kind: 'new Function', expression, approved,
        ...(approved ? { reason: 'empty-capability-probe' } : {}),
      })
      if (!approved) pushFailure(`${file}:${lineOf(node)}: dynamic evaluation ${expression} is not allowed`)
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      const expression = normalizeExpression(node.getText(sf)).slice(0, 120)
      evaluations.push({ file, line: lineOf(node), kind: 'Function', expression, approved: false })
      pushFailure(`${file}:${lineOf(node)}: dynamic evaluation ${expression} is not allowed`)
    }

    const nextAncestors = [...ancestors, node]
    ts.forEachChild(node, child => visit(child, nextAncestors))
  }
  ts.forEachChild(sf, child => visit(child, []))

  for (const access of envAccesses) {
    if (FORBIDDEN_ENV_NAME.test(access.name)) {
      pushFailure(`${access.file}:${access.line}: forbidden environment switch ${access.name} is not allowed`)
    } else if (!ENV_ALLOWLIST_SET.has(access.name)) {
      pushFailure(`${access.file}:${access.line}: unknown environment access ${access.name} is not allowed`)
    }
  }
  for (const violation of envViolations) {
    pushFailure(`${violation.file}:${violation.line}: non-literal environment read ${violation.expression || '(computed)'} is not allowed`)
  }
  for (const finding of hookFindings) {
    pushFailure(`${finding.file}:${finding.line}: hidden ${finding.label} ${finding.kind} "${finding.text}" in executable code`)
  }

  return {
    file,
    staticImports,
    dynamicImports,
    evaluations,
    envAccesses,
    envViolations,
    envNames: sortStrings(envAccesses.map(access => access.name)),
    hookFindings,
    sourceMapComments,
    relativeSpecifiers,
    approvedEdges,
    failures,
  }
}

// ---------------------------------------------------------------------------
// Packed tarball audit
// ---------------------------------------------------------------------------

function resolveRelativePacked(fromFile, specifier, relFileSet) {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier))
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) return undefined
  const candidates = [base]
  if (posix.extname(base) === '') candidates.push(`${base}.js`, `${base}.json`, `${base}/index.js`)
  for (const candidate of candidates) {
    if (relFileSet.has(candidate)) return candidate
  }
  return undefined
}

function collectPatchRows(document) {
  const rows = []
  const push = value => {
    if (!Array.isArray(value)) return
    for (const row of value) if (row !== null && typeof row === 'object') rows.push(row)
  }
  if (Array.isArray(document)) {
    for (const item of document) {
      if (item === null || typeof item !== 'object') continue
      push(item.insert); push(item.append); push(item.prepend)
      if (typeof item.name === 'string') rows.push(item)
    }
  } else if (document !== null && typeof document === 'object') {
    push(document.insert); push(document.append); push(document.prepend)
    if (typeof document.name === 'string') rows.push(document)
  }
  return rows
}

function runtimeTargetFromExport(entry) {
  if (typeof entry === 'string') return entry
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    if (typeof entry.default === 'string') return entry.default
    if (typeof entry.import === 'string') return entry.import
  }
  return undefined
}

function reportConditionMap(exportsField) {
  const reported = {}
  if (exportsField === null || exportsField === undefined) return reported
  if (typeof exportsField === 'string') return { '.': { default: exportsField } }
  if (typeof exportsField !== 'object' || Array.isArray(exportsField)) return reported
  const entries = Object.entries(exportsField)
  const looksLikeConditionMap = entries.length > 0 && entries.every(([key]) => !key.startsWith('.'))
  const source = looksLikeConditionMap ? { '.': exportsField } : exportsField
  for (const [subpath, value] of Object.entries(source).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (typeof value === 'string') {
      reported[subpath] = { default: value }
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const conditions = {}
      for (const key of Object.keys(value).sort()) {
        if (typeof value[key] === 'string') conditions[key] = value[key]
      }
      reported[subpath] = conditions
    }
  }
  return reported
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function validatePackedExports({
  exportsField, relFileSet, failures, runtimeEntries, conditions,
}) {
  const pushFailure = message => { if (!failures.includes(message)) failures.push(message) }
  if (exportsField === null || exportsField === undefined) {
    pushFailure('package.json exports is missing')
    return {}
  }
  let map = exportsField
  if (typeof exportsField === 'string') map = { '.': exportsField }
  else if (typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    pushFailure('package.json exports must be an object or string')
    return {}
  } else if (Object.keys(exportsField).length > 0 && Object.keys(exportsField).every(key => !key.startsWith('.'))) {
    map = { '.': exportsField }
  }
  const reported = {}
  for (const subpath of Object.keys(map).sort()) {
    if (!subpath.startsWith('.')) {
      pushFailure(`package.json exports has invalid subpath ${JSON.stringify(subpath)}`)
      continue
    }
    const entry = map[subpath]
    const conditionMap = {}
    reported[subpath] = conditionMap
    if (typeof entry === 'string') {
      conditionMap.default = entry
    } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      for (const condition of Object.keys(entry).sort()) {
        if (!ALLOWED_EXPORT_CONDITIONS.has(condition)) {
          pushFailure(`exports ${subpath}: unknown condition "${condition}" (condition drift)`)
        }
        const target = entry[condition]
        if (typeof target !== 'string') {
          pushFailure(`exports ${subpath}.${condition}: target must be a relative string`)
          continue
        }
        conditionMap[condition] = target
      }
      if (!Object.keys(entry).some(key => key === 'default' || key === 'import')) {
        pushFailure(`exports ${subpath}: no runtime export condition (default/import)`)
      }
    } else {
      pushFailure(`exports ${subpath}: target must be a string or condition object`)
      continue
    }
    for (const condition of Object.keys(conditionMap)) {
      const target = conditionMap[condition]
      if (!target.startsWith('./')) {
        pushFailure(`exports ${subpath}.${condition}: target ${JSON.stringify(target)} must be relative (./...)`)
        continue
      }
      if (target.includes('\\') || target.includes('\0')) {
        pushFailure(`exports ${subpath}.${condition}: target ${JSON.stringify(target)} contains unsafe characters`)
        continue
      }
      const parts = target.slice(2).split('/')
      if (parts.some(part => part === '' || part === '.' || part === '..')) {
        pushFailure(`exports ${subpath}.${condition}: target ${JSON.stringify(target)} is not a safe in-package path`)
        continue
      }
      const runtime = condition !== 'types'
      if (target.includes('*')) {
        const pattern = new RegExp(`^${target.slice(2).split('*').map(escapeRegExp).join('.+')}$`, 'u')
        const matches = [...relFileSet].filter(file => pattern.test(file))
        if (matches.length === 0) pushFailure(`exports ${subpath}.${condition}: target ${JSON.stringify(target)} matches no packed member`)
        if (runtime) {
          for (const match of matches) {
            if (EXECUTABLE_LIB_FILE.test(match)) runtimeEntries.add(match)
          }
        }
        continue
      }
      const rel = target.slice(2)
      if (!relFileSet.has(rel)) {
        pushFailure(`exports ${subpath}.${condition}: target ${JSON.stringify(target)} is not in the tarball`)
        continue
      }
      if (runtime && EXECUTABLE_LIB_FILE.test(rel)) runtimeEntries.add(rel)
    }
  }
  Object.assign(conditions, reported)
  return reported
}

function readLatestMetafileInventory(metafileRoot, root, failures) {
  const pushFailure = message => { if (!failures.includes(message)) failures.push(message) }
  const inventory = new Map()
  let host
  for (const face of REQUIRED_METAFILE_FACES) {
    const file = join(resolve(root, metafileRoot), `${face}.json`)
    if (!existsSync(file)) {
      pushFailure(`missing build metafile ${face}.json`)
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      pushFailure(`build metafile ${face}.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      pushFailure(`build metafile ${face}.json must contain an object`)
      continue
    }
    if (typeof parsed.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(parsed.digest)) {
      pushFailure(`build metafile ${face}.json has no valid digest`)
    } else {
      let expected
      try { expected = computeMetafileDigest(parsed) } catch { expected = undefined }
      if (expected !== parsed.digest) pushFailure(`build metafile ${face}.json digest does not match its payload`)
      else if (face === 'host' && parsed.schema === 1 && parsed.face === face) host = parsed
    }
    if (parsed.chunks === null || typeof parsed.chunks !== 'object' || Array.isArray(parsed.chunks)) {
      pushFailure(`build metafile ${face}.json has no chunks map`)
      continue
    }
    for (const chunkFile of Object.keys(parsed.chunks)) inventory.set(chunkFile, face)
  }
  return { inventory, host }
}

// The management process imports a pinned file URL outside the package graph.
// Verify its private Host façade and rendered implementation before adding
// that one external edge. An orphan with the right name is insufficient.
function addManagedEntry({ host, pkg, graph, source, runtimeEntries, pushFailure }) {
  const entry = host?.entries?.['authority-launcher']
  const facade = host?.chunks?.[launcher]
  const prefix = `private launcher ${launcher}`
  const bin = typeof pkg?.bin === 'string' ? [pkg.bin] : Object.values(pkg?.bin ?? {})
  if (runtimeEntries.has(launcher) || [...graph.values()].some(edges => edges.has(launcher)) ||
    [pkg?.main, pkg?.module, ...bin].some(path => typeof path === 'string' && posix.normalize(path) === launcher)) {
    return pushFailure(`${prefix} must not be public or imported from the packed runtime`)
  }
  const origin = 'src/production/launcher.ts'
  if (!source || entry?.file !== launcher || facade?.type !== 'chunk' || facade.isEntry !== true ||
    facade.isDynamicEntry !== false || facade.facadeModuleId !== origin) {
    return pushFailure(`${prefix} requires its verified Host entry and source façade`)
  }

  const edges = graph.get(launcher)
  const matches = (list, set) => Array.isArray(list) && list.length === set.size && [...set].every(name => list.includes(name))
  if (![entry, facade].every(row => matches(row.imports, edges) && matches(row.dynamicImports, new Set()))) {
    return pushFailure(`${prefix} imports differ from the Host build`)
  }

  // tsdown emits a named-import façade. Follow the bindings, since a
  // side-effect-only import does not connect the API to its implementation.
  const sf = ts.createSourceFile(launcher, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const imports = new Map()
  const exports = new Map()
  for (const node of sf.statements) {
    if (!ts.isImportDeclaration(node) || !isStringLiteralValue(node.moduleSpecifier)) continue
    const bindings = node.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    const file = resolveRelativePacked(launcher, node.moduleSpecifier.text, edges)
    const provided = host.chunks[file]?.exports
    for (const item of bindings.elements) {
      if (file && Array.isArray(provided) && provided.includes((item.propertyName ?? item.name).text)) {
        imports.set(item.name.text, file)
      }
    }
  }
  for (const node of sf.statements) {
    if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const item of node.exportClause.elements) exports.set(item.name.text, imports.get((item.propertyName ?? item.name).text))
    }
  }
  const names = new Set(exports.keys())
  if (sf.parseDiagnostics.length || [...exports.values()].includes(undefined) ||
    ![entry, facade].every(row => matches(row.exports, names)) ||
    !['inspectHostProgram', 'verifyInstalledModes', 'installProfile', 'openInstalledSupervisor',
      'serveInheritedHost', 'serveInstalledHost', 'confirmInstalledMigration', 'runInstallationConsole'].every(name => names.has(name))) {
    return pushFailure(`${prefix} does not expose the private management API declared by the Host build`)
  }
  for (const [id, method] of [[origin, 'serveInheritedHost'], ['src/production/installer.ts', 'installProfile'],
    ['src/production/managed-boot.ts', 'serveInstalledHost'],
    ['src/production/installation-console.ts', 'runInstallationConsole']]) {
    if (!Array.isArray(host.modules) || !host.modules.some(row => row?.id === id && row.chunk === exports.get(method) &&
      Number.isSafeInteger(row.renderedLength) && row.renderedLength > 0 &&
      Array.isArray(host.chunks[row.chunk]?.moduleIds) && host.chunks[row.chunk].moduleIds.includes(id))) {
      return pushFailure(`${prefix} lacks a packed edge to rendered ${id}`)
    }
  }
  runtimeEntries.add(launcher)
}

/**
 * Audit one real packed artifact (scoped or alias).
 *
 * @param options - `{ tarball, packageName, root, metafileRoot }`.
 * @returns audit summary with failures.
 */
export async function auditPackedIsolation({
  tarball, packageName, root = REPO_ROOT, metafileRoot,
} = {}) {
  const failures = []
  const testModules = new Set()
  const envNames = new Set()
  const dynamicImports = []
  const conditions = {}
  let tarballPackageName = typeof packageName === 'string' ? packageName : undefined
  let version
  let reachable = []
  let unreachable = []
  const pushFailure = message => { if (!failures.includes(message)) failures.push(message) }

  if (typeof tarball !== 'string' || tarball === '') {
    pushFailure('a tarball path is required')
    return {
      ok: false, packageName: tarballPackageName, version, conditions,
      chunks: { reachable, unreachable }, envNames: [], dynamicImports: [], testModules: [], failures,
    }
  }

  let reader
  try {
    reader = await openTarGz(resolve(root, tarball), { maxArchiveBytes: 512 * 1024 * 1024 })
  } catch (error) {
    pushFailure(`cannot read packed tarball: ${error instanceof Error ? error.message : String(error)}`)
    return {
      ok: false, packageName: tarballPackageName, version, conditions,
      chunks: { reachable, unreachable }, envNames: [], dynamicImports: [], testModules: [], failures,
    }
  }

  const names = [...reader.keys()].sort()
  const relFileSet = new Set()
  for (const name of names) {
    if (!name.startsWith('package/')) {
      pushFailure(`packed member ${name} is outside package/`)
      continue
    }
    const rel = name.slice('package/'.length)
    if (reader.members.get(name)?.type !== '5') relFileSet.add(rel)
    const forbidden = classifyForbiddenPath(rel)
    if (forbidden !== undefined) {
      pushFailure(`packed member ${name}: ${forbidden.reason}`)
      if (forbidden.test) testModules.add(rel)
    }
  }

  let pkg
  if (!reader.has('package/package.json')) {
    pushFailure('package/package.json is missing')
  } else {
    const raw = await reader.read('package/package.json', { maxBytes: 1024 * 1024 })
    try {
      pkg = JSON.parse(raw.toString('utf8'))
    } catch (error) {
      pushFailure(`package/package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (pkg !== undefined) {
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
      pushFailure('package/package.json must be an object')
      pkg = undefined
    }
  }
  if (pkg !== undefined) {
    if (typeof pkg.name !== 'string' || pkg.name === '') pushFailure('package/package.json name is missing')
    else {
      tarballPackageName = pkg.name
      if (typeof packageName === 'string' && packageName !== pkg.name) {
        pushFailure(`packed package name ${pkg.name} does not match expected ${packageName}`)
      }
    }
    if (typeof pkg.version !== 'string' || pkg.version === '') pushFailure('package/package.json version is missing')
    else version = pkg.version
    conditionsFor(pkg.exports, conditions)
  }

  const optionalPeers = new Set(Object.entries(pkg?.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta?.optional === true)
    .map(([name]) => name))
  const runtimeEntries = new Set()
  validatePackedExports({
    exportsField: pkg?.exports,
    relFileSet,
    failures,
    runtimeEntries,
    conditions,
  })

  if (reader.has('package/cordis.patch.yml')) {
    let document
    try {
      const raw = await reader.read('package/cordis.patch.yml', { maxBytes: 4 * 1024 * 1024 })
      document = parseYaml(raw.toString('utf8'), { logLevel: 'error' })
    } catch (error) {
      pushFailure(`cordis.patch.yml is not valid YAML: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (document !== undefined && pkg !== undefined && typeof pkg.name === 'string') {
      for (const row of collectPatchRows(document)) {
        if (typeof row.name !== 'string') continue
        let subpath
        if (row.name === pkg.name) subpath = '.'
        else if (row.name.startsWith(`${pkg.name}/`)) subpath = `.${row.name.slice(pkg.name.length)}`
        else continue
        let entry = pkg.exports?.[subpath]
        if (entry === undefined && subpath === '.') entry = pkg.main
        if (entry === undefined && typeof pkg.exports === 'string' && subpath === '.') entry = pkg.exports
        if (entry === undefined) {
          pushFailure(`cordis.patch.yml row ${String(row.id ?? row.name)} names ${row.name}, which has no resolvable exports entry`)
          continue
        }
        const target = runtimeTargetFromExport(entry)
        if (target === undefined || !target.startsWith('./')) {
          pushFailure(`cordis.patch.yml row ${String(row.id ?? row.name)} resolves to invalid export target ${String(target)}`)
          continue
        }
        const rel = target.slice(2)
        if (!relFileSet.has(rel)) {
          pushFailure(`cordis.patch.yml row ${String(row.id ?? row.name)} resolves to missing ${target}`)
          continue
        }
        if (EXECUTABLE_LIB_FILE.test(rel)) runtimeEntries.add(rel)
      }
    }
  }

  for (const entry of STANDALONE_RUNTIME_ENTRIES) {
    if (relFileSet.has(entry)) runtimeEntries.add(entry)
  }
  if (relFileSet.has('lib/auto-review.js')) {
    for (const fork of ['lib/auto-review-current.js', 'lib/auto-review-legacy.js']) {
      if (!relFileSet.has(fork)) pushFailure(`review fork entry ${fork} is missing for lib/auto-review.js`)
    }
  }

  const executableFiles = [...relFileSet].filter(rel => EXECUTABLE_LIB_FILE.test(rel)).sort()
  const packedDataFiles = [...relFileSet].filter(rel => rel.endsWith('.json')).sort()
  for (const file of packedDataFiles) {
    const raw = await reader.read(`package/${file}`, { maxBytes: 32 * 1024 * 1024 })
    const analysis = analyzeExecutableSource(raw.toString('utf8'), { file })
    for (const failure of analysis.failures) pushFailure(failure)
  }
  const graph = new Map()
  let launcherSource
  for (const file of executableFiles) {
    const raw = await reader.read(`package/${file}`, { maxBytes: 32 * 1024 * 1024 })
    const source = raw.toString('utf8')
    if (file === launcher) launcherSource = source
    const analysis = analyzeExecutableSource(source, { file, optionalPeers })
    for (const name of analysis.envNames) envNames.add(name)
    for (const item of analysis.dynamicImports) dynamicImports.push(item)
    for (const failure of analysis.failures) pushFailure(failure)
    const edges = new Set()
    for (const ref of analysis.relativeSpecifiers) {
      const resolved = resolveRelativePacked(file, ref.specifier, relFileSet)
      if (resolved === undefined) {
        pushFailure(`${file}:${ref.line}: ${ref.kind} ${ref.specifier} resolves to no packed member`)
        continue
      }
      if (EXECUTABLE_LIB_FILE.test(resolved)) edges.add(resolved)
    }
    for (const edge of analysis.approvedEdges) {
      if (!relFileSet.has(edge.target)) {
        pushFailure(`${file}:${edge.line}: ${edge.reason} target ${edge.target} is not packed`)
        continue
      }
      edges.add(edge.target)
    }
    graph.set(file, edges)
  }

  const metadata = metafileRoot === undefined ? undefined : readLatestMetafileInventory(metafileRoot, root, failures)
  if (metadata || graph.has(launcher)) {
    addManagedEntry({ host: metadata?.host, pkg, graph, source: launcherSource, runtimeEntries, pushFailure })
  }

  const reached = new Set()
  const queue = [...runtimeEntries].filter(entry => EXECUTABLE_LIB_FILE.test(entry) && relFileSet.has(entry)).sort()
  while (queue.length > 0) {
    const file = queue.pop()
    if (reached.has(file)) continue
    reached.add(file)
    for (const next of graph.get(file) ?? []) {
      if (!reached.has(next)) queue.push(next)
    }
  }
  reachable = [...reached].sort()
  unreachable = executableFiles.filter(file => !reached.has(file))
  for (const file of unreachable) {
    pushFailure(`unreferenced executable chunk ${file} is not reachable from declared exports, cordis.patch.yml rows or standalone runtime entries`)
  }

  if (metadata) {
    const { inventory } = metadata
    for (const file of executableFiles) {
      if (!file.startsWith('lib/')) continue
      if (!inventory.has(file)) pushFailure(`packed executable chunk ${file} is not attributed by any build metafile`)
    }
    for (const [chunkFile] of inventory) {
      if (!relFileSet.has(chunkFile)) pushFailure(`build metafile chunk ${chunkFile} is not packed in ${basename(tarball)}`)
    }
  }

  const sortedDynamicImports = dynamicImports.sort((left, right) => {
    if (left.file !== right.file) return left.file < right.file ? -1 : 1
    if (left.line !== right.line) return left.line - right.line
    if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1
    const leftText = left.specifier ?? left.expression ?? ''
    const rightText = right.specifier ?? right.expression ?? ''
    return leftText < rightText ? -1 : leftText > rightText ? 1 : 0
  })

  return {
    ok: failures.length === 0,
    packageName: tarballPackageName ?? null,
    version: version ?? null,
    conditions,
    chunks: { reachable, unreachable },
    envNames: sortStrings([...envNames]),
    dynamicImports: sortedDynamicImports,
    testModules: sortStrings([...testModules]),
    failures,
  }
}

function conditionsFor(exportsField, target) {
  Object.assign(target, reportConditionMap(exportsField))
}

// ---------------------------------------------------------------------------
// Build metafile audit
// ---------------------------------------------------------------------------

function collectTimestampFields(value, path, hits) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectTimestampFields(item, `${path}[${index}]`, hits))
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const [key, nested] of Object.entries(value)) {
    const nextPath = path === '' ? key : `${path}.${key}`
    if (TIMESTAMP_KEYS.has(key.toLowerCase())) hits.push(nextPath)
    collectTimestampFields(nested, nextPath, hits)
  }
}

function collectAbsolutePaths(value, rootPosix, path, hits) {
  if (typeof value === 'string') {
    if (rootPosix !== '' && value.includes(rootPosix)) {
      hits.push(`${path} contains the absolute repository root`)
      return
    }
    if (/^(?:\/|[A-Za-z]:[\\/])/u.test(value)) hits.push(`${path} is an absolute path`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectAbsolutePaths(item, rootPosix, `${path}[${index}]`, hits))
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const [key, nested] of Object.entries(value)) {
    collectAbsolutePaths(nested, rootPosix, path === '' ? key : `${path}.${key}`, hits)
  }
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateMetafileDocument({
  face, metafile, rootAbs, testModules, failures, dynamicImports,
}) {
  const pushFailure = message => { if (!failures.includes(message)) failures.push(message) }
  if (metafile.schema !== 1) pushFailure(`${face}.json schema must be 1`)
  if (metafile.face !== face) pushFailure(`${face}.json face must be ${JSON.stringify(face)}`)
  if (typeof metafile.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(metafile.digest)) {
    pushFailure(`${face}.json digest is missing or malformed`)
  } else {
    let expected
    try { expected = computeMetafileDigest(metafile) } catch (error) {
      pushFailure(`${face}.json digest cannot be recomputed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (expected !== undefined && expected !== metafile.digest) {
      pushFailure(`${face}.json digest does not match its deterministic payload`)
    }
  }
  const rootPosix = toPosix(rootAbs).replace(/\/+$/u, '')
  const timestampHits = []
  collectTimestampFields(metafile, '', timestampHits)
  for (const hit of timestampHits) pushFailure(`${face}.json contains non-deterministic timestamp field ${hit}`)
  const absoluteHits = []
  collectAbsolutePaths(metafile, rootPosix, '', absoluteHits)
  for (const hit of absoluteHits) pushFailure(`${face}.json ${hit}`)

  if (!isPlainObject(metafile.entries)) {
    pushFailure(`${face}.json entries must be an object`)
  }
  if (!isPlainObject(metafile.chunks)) {
    pushFailure(`${face}.json chunks must be an object`)
  }
  if (!Array.isArray(metafile.modules)) pushFailure(`${face}.json modules must be an array`)
  if (!Array.isArray(metafile.externalImports)) pushFailure(`${face}.json externalImports must be an array`)
  const chunks = isPlainObject(metafile.chunks) ? metafile.chunks : {}
  const entries = isPlainObject(metafile.entries) ? metafile.entries : {}

  for (const [entryName, entry] of Object.entries(entries)) {
    if (!isPlainObject(entry) || typeof entry.file !== 'string') {
      pushFailure(`${face}.json entry ${entryName} is malformed`)
      continue
    }
    const forbidden = classifyForbiddenPath(entry.file)
    if (forbidden !== undefined) {
      pushFailure(`${face}.json entry ${entryName} file ${entry.file}: ${forbidden.reason}`)
      if (forbidden.test) testModules.add(entry.file)
    }
    if (chunks[entry.file] === undefined) {
      pushFailure(`${face}.json entry ${entryName} references missing chunk ${entry.file}`)
    }
    if (!isStringArray(entry.modules)) pushFailure(`${face}.json entry ${entryName}.modules must be an array of ids`)
    if (!isStringArray(entry.imports)) pushFailure(`${face}.json entry ${entryName}.imports must be an array of specifiers`)
    if (!isStringArray(entry.dynamicImports)) pushFailure(`${face}.json entry ${entryName}.dynamicImports must be an array`)
    if (!isStringArray(entry.exports)) pushFailure(`${face}.json entry ${entryName}.exports must be an array`)
  }

  for (const [chunkFile, chunk] of Object.entries(chunks)) {
    if (!isPlainObject(chunk)) {
      pushFailure(`${face}.json chunk ${chunkFile} is malformed`)
      continue
    }
    const forbidden = classifyForbiddenPath(chunkFile)
    if (forbidden !== undefined) {
      pushFailure(`${face}.json chunk ${chunkFile}: ${forbidden.reason}`)
      if (forbidden.test) testModules.add(chunkFile)
    }
    if (!chunkFile.startsWith('lib/')) pushFailure(`${face}.json chunk ${chunkFile} is not under lib/`)
    else if (!existsSync(join(rootAbs, chunkFile))) {
      pushFailure(`${face}.json chunk ${chunkFile} is not present in the build output`)
    }
    if (typeof chunk.type !== 'string' || chunk.type === '') pushFailure(`${face}.json chunk ${chunkFile}.type is missing`)
    if (typeof chunk.isEntry !== 'boolean') pushFailure(`${face}.json chunk ${chunkFile}.isEntry must be boolean`)
    if (typeof chunk.isDynamicEntry !== 'boolean') pushFailure(`${face}.json chunk ${chunkFile}.isDynamicEntry must be boolean`)
    if (chunk.facadeModuleId !== null && typeof chunk.facadeModuleId !== 'string') {
      pushFailure(`${face}.json chunk ${chunkFile}.facadeModuleId must be a string or null`)
    } else if (typeof chunk.facadeModuleId === 'string') {
      const facadeForbidden = classifyForbiddenPath(chunk.facadeModuleId)
      if (facadeForbidden !== undefined) {
        pushFailure(`${face}.json chunk ${chunkFile} facade ${chunk.facadeModuleId}: ${facadeForbidden.reason}`)
        if (facadeForbidden.test) testModules.add(chunk.facadeModuleId)
      }
    }
    if (!isStringArray(chunk.imports)) pushFailure(`${face}.json chunk ${chunkFile}.imports must be an array`)
    else {
      for (const specifier of chunk.imports) {
        const forbiddenSpecifier = classifyForbiddenPath(specifier)
        if (forbiddenSpecifier !== undefined) pushFailure(`${face}.json chunk ${chunkFile} imports ${specifier}: ${forbiddenSpecifier.reason}`)
      }
    }
    if (!isStringArray(chunk.dynamicImports)) pushFailure(`${face}.json chunk ${chunkFile}.dynamicImports must be an array`)
    else {
      for (const specifier of chunk.dynamicImports) {
        dynamicImports.push({ file: chunkFile, kind: 'metafile dynamic import', specifier, approved: true })
        const forbiddenSpecifier = classifyForbiddenPath(specifier)
        if (forbiddenSpecifier !== undefined) pushFailure(`${face}.json chunk ${chunkFile} dynamically imports ${specifier}: ${forbiddenSpecifier.reason}`)
      }
    }
    if (!isStringArray(chunk.moduleIds)) pushFailure(`${face}.json chunk ${chunkFile}.moduleIds must be an array`)
    if (!isStringArray(chunk.exports)) pushFailure(`${face}.json chunk ${chunkFile}.exports must be an array`)
  }

  if (Array.isArray(metafile.modules)) {
    for (const [index, module] of metafile.modules.entries()) {
      if (!isPlainObject(module) || typeof module.id !== 'string' || typeof module.chunk !== 'string'
        || typeof module.renderedLength !== 'number' || !Number.isFinite(module.renderedLength)
        || typeof module.moduleType !== 'string') {
        pushFailure(`${face}.json module #${index} is malformed`)
        continue
      }
      const forbidden = classifyForbiddenPath(module.id)
      if (forbidden !== undefined) {
        pushFailure(`${face}.json module ${module.id}: ${forbidden.reason}`)
        if (forbidden.test) testModules.add(module.id)
      }
      if (chunks[module.chunk] === undefined) {
        pushFailure(`${face}.json module ${module.id} references unknown chunk ${module.chunk}`)
      } else if (!Array.isArray(chunks[module.chunk].moduleIds)
        || !chunks[module.chunk].moduleIds.includes(module.id)) {
        pushFailure(`${face}.json module ${module.id} is not listed in chunk ${module.chunk}.moduleIds`)
      }
    }
  }

  if (Array.isArray(metafile.externalImports)) {
    for (const [index, item] of metafile.externalImports.entries()) {
      if (!isPlainObject(item) || typeof item.from !== 'string' || typeof item.specifier !== 'string'
        || (item.type !== 'static' && item.type !== 'dynamic')) {
        pushFailure(`${face}.json externalImports #${index} is malformed`)
        continue
      }
      if (chunks[item.from] === undefined) {
        pushFailure(`${face}.json external import ${item.specifier} references unknown chunk ${item.from}`)
      }
      const forbidden = classifyForbiddenPath(item.specifier)
      if (forbidden !== undefined) {
        pushFailure(`${face}.json external import ${item.specifier} from ${item.from}: ${forbidden.reason}`)
        if (forbidden.test) testModules.add(item.specifier)
      }
    }
  }

  // Within-face chunk reachability.
  const internalEdges = new Map()
  for (const [chunkFile, chunk] of Object.entries(chunks)) {
    const edges = new Set()
    if (isPlainObject(chunk)) {
      for (const specifier of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
        if (typeof specifier === 'string' && chunks[specifier] !== undefined) edges.add(specifier)
      }
    }
    internalEdges.set(chunkFile, edges)
  }
  const reached = new Set()
  const queue = Object.values(entries).map(entry => entry?.file).filter(file => typeof file === 'string' && chunks[file] !== undefined)
  while (queue.length > 0) {
    const file = queue.pop()
    if (reached.has(file)) continue
    reached.add(file)
    for (const next of internalEdges.get(file) ?? []) if (!reached.has(next)) queue.push(next)
  }
  const unreachable = Object.keys(chunks).filter(file => !reached.has(file)).sort()
  for (const file of unreachable) pushFailure(`${face}.json chunk ${file} is unreachable from entries`)
  return { reachable: [...reached].sort(), unreachable }
}

/**
 * Audit the three build metafiles emitted by tsdown.
 *
 * @param options - `{ root, metafileRoot }`.
 * @returns audit summary with graph separation metadata and failures.
 */
export function auditBuildMetafiles({
  root = REPO_ROOT, metafileRoot = join(root, '.engineering', 'metafile'),
} = {}) {
  const rootAbs = resolve(root)
  const failures = []
  const testModules = new Set()
  const dynamicImports = []
  const reachable = new Set()
  const unreachable = new Set()
  const faces = {}
  const conditions = {}
  let packageName = null
  let version = null
  const pushFailure = message => { if (!failures.includes(message)) failures.push(message) }

  try {
    const manifest = JSON.parse(readFileSync(join(rootAbs, 'package.json'), 'utf8'))
    if (typeof manifest.name === 'string') packageName = manifest.name
    if (typeof manifest.version === 'string') version = manifest.version
    conditionsFor(manifest.exports, conditions)
  } catch (error) {
    pushFailure(`cannot read root package.json: ${error instanceof Error ? error.message : String(error)}`)
  }

  const metafileDir = resolve(rootAbs, metafileRoot)
  for (const face of REQUIRED_METAFILE_FACES) {
    const file = join(metafileDir, `${face}.json`)
    if (!existsSync(file)) {
      pushFailure(`missing build metafile ${face}.json`)
      continue
    }
    let metafile
    try {
      metafile = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      pushFailure(`build metafile ${face}.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!isPlainObject(metafile)) {
      pushFailure(`build metafile ${face}.json must be a JSON object`)
      continue
    }
    const faceResult = validateMetafileDocument({
      face, metafile, rootAbs, testModules, failures, dynamicImports,
    })
    for (const chunkFile of faceResult.reachable) reachable.add(chunkFile)
    for (const chunkFile of faceResult.unreachable) unreachable.add(chunkFile)
    faces[face] = {
      file: `.engineering/metafile/${face}.json`,
      digest: typeof metafile.digest === 'string' ? metafile.digest : null,
      entries: isPlainObject(metafile.entries) ? Object.keys(metafile.entries).length : 0,
      chunks: isPlainObject(metafile.chunks) ? Object.keys(metafile.chunks).length : 0,
      modules: Array.isArray(metafile.modules) ? metafile.modules.length : 0,
      externalImports: Array.isArray(metafile.externalImports) ? metafile.externalImports.length : 0,
    }
  }

  const allProductionModules = new Set()
  for (const face of REQUIRED_METAFILE_FACES) {
    const file = join(metafileDir, `${face}.json`)
    if (!existsSync(file)) continue
    try {
      const metafile = JSON.parse(readFileSync(file, 'utf8'))
      if (Array.isArray(metafile.modules)) {
        for (const module of metafile.modules) {
          if (isPlainObject(module) && typeof module.id === 'string') {
            if (/^(?:src|packages)\//u.test(module.id)) allProductionModules.add(module.id)
          }
        }
      }
    } catch {
      // already reported above
    }
  }
  const overlap = [...testModules].filter(id => /^(?:src|packages)\//u.test(id)).sort()
  if (overlap.length > 0) {
    pushFailure(`production/test graph overlap is not empty: ${overlap.join(', ')}`)
  }
  for (const testModule of testModules) {
    pushFailure(`test/experimental module in build metafile: ${testModule}`)
  }

  const sortedDynamicImports = dynamicImports.sort((left, right) => {
    if (left.file !== right.file) return left.file < right.file ? -1 : 1
    return left.specifier < right.specifier ? -1 : left.specifier > right.specifier ? 1 : 0
  })

  return {
    ok: failures.length === 0,
    packageName,
    version,
    conditions,
    chunks: { reachable: [...reachable].sort(), unreachable: [...unreachable].sort() },
    envNames: [],
    dynamicImports: sortedDynamicImports,
    testModules: [...testModules].sort(),
    failures,
    faces,
    separation: {
      productionRoots: [...PRODUCTION_SOURCE_ROOTS],
      testRootsExcluded: [...TEST_ROOTS_EXCLUDED],
      productionModuleCount: allProductionModules.size,
      testModuleCount: testModules.size,
      overlap,
    },
  }
}
