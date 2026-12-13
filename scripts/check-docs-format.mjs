#!/usr/bin/env node
// Supplementary deterministic format & relation gate (v2).
// Keep scripts/check-docs.mjs enabled alongside this script.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (key, fallback) => {
  const i = args.indexOf(key);
  if (i < 0) return fallback;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error(`Missing ${key} value`);
  return args[i + 1];
};

const root = path.resolve(option('--root', home));
const schemaPath = fs.existsSync(path.join(root, '.agent/docs-policy/schema.json'))
  ? path.join(root, '.agent/docs-policy/schema.json')
  : path.join(home, '.agent/docs-policy/schema.json');
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

const sha256Re = /^[a-f0-9]{64}$/;
const sha1Re = /^[a-f0-9]{40}$/;
const errors = [];
const err = (rule, file, message, line = 1) => errors.push({ rule, file, line, message });

const files = new Set();
const hashes = new Map();
const hashFile = async (rel) => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path.join(root, rel))) digest.update(chunk);
  return digest.digest('hex');
};
async function scan(dir) {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) return;
  if (fs.lstatSync(full).isSymbolicLink()) {
    err('DOC001', dir, 'Symlink managed directory');
    return;
  }
  for (const entry of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      err('DOC001', rel, 'Symlinks are not managed documents');
      continue;
    }
    if (entry.isDirectory()) await scan(rel);
    else if (entry.isFile() && entry.name !== '.gitkeep') {
      files.add(rel);
      hashes.set(rel, await hashFile(rel));
    }
  }
}

await scan('docs');
await scan('.agent/note');

if (args.includes('--inventory')) {
  const entries = Object.fromEntries([...hashes].sort(([a], [b]) => a.localeCompare(b)));
  console.log(JSON.stringify({ version: 1, entries }, null, 2));
  if (errors.length) {
    console.error(JSON.stringify(errors));
    process.exitCode = 1;
  }
  process.exit(errors.length ? 1 : 0);
}

const legacyPath = path.join(root, '.agent/docs-policy/legacy.json');
let legacy = {};
if (fs.existsSync(legacyPath)) {
  try {
    const m = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    if (m.version !== 1 || !m.entries || Array.isArray(m.entries) || typeof m.entries !== 'object') {
      throw Error('Invalid legacy manifest format');
    }
    legacy = m.entries;
    for (const [p, h] of Object.entries(legacy)) {
      if (!/^(docs\/|\.agent\/note\/)/.test(p) || !files.has(p) || !sha256Re.test(h)) {
        err('DOC002', p, 'Invalid or stale legacy entry; remove it when migrating or deleting');
      }
    }
  } catch (e) {
    err('DOC002', '.agent/docs-policy/legacy.json', e.message);
  }
}

const baseLegacy = option('--base-legacy', null);
if (baseLegacy) {
  try {
    const b = JSON.parse(fs.readFileSync(baseLegacy, 'utf8'));
    if (b.version !== 1 || !b.entries || typeof b.entries !== 'object' || Array.isArray(b.entries)) {
      throw Error('Invalid base manifest format');
    }
    for (const [p, h] of Object.entries(legacy)) {
      if (!Object.hasOwn(b.entries, p) || b.entries[p] !== h) {
        err('DOC002', p, 'Legacy manifest is deletion-only after bootstrap');
      }
    }
  } catch (e) {
    err('DOC002', baseLegacy, e.message);
  }
}

const allowedKeys = new Set([
  'schema', 'id', 'type', 'status', 'lang', 'date',
  'as_of', 'baseline', 'result', 'source_sha256',
  'supersedes', 'superseded_by', 'amends', 'amended_by',
  'acceptance', 'closure_report', 'freeze_base', 'previous_target'
]);
const adrArrayKeys = new Set(['supersedes', 'superseded_by', 'amends', 'amended_by']);
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;

function unquoteScalar(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseMetadata(lines, rel) {
  if (lines[0] !== '---') {
    err('DOC010', rel, 'Missing YAML frontmatter; start from the matching template');
    return null;
  }
  const end = lines.indexOf('---', 1);
  if (end < 0) {
    err('DOC010', rel, 'Unclosed YAML frontmatter block');
    return null;
  }
  const m = Object.create(null);
  for (let i = 1; i < end; i++) {
    const match = /^([a-z_][a-z0-9_]*): (.+)$/.exec(lines[i]);
    if (!match) {
      err('DOC010', rel, 'Use one key: value per line; no nested YAML', i + 1);
      continue;
    }
    const [, k, rawVal] = match;
    if (!allowedKeys.has(k) || Object.hasOwn(m, k)) {
      err('DOC010', rel, `Unknown or duplicate metadata key: ${k}`, i + 1);
      continue;
    }
    if (adrArrayKeys.has(k)) {
      try {
        const a = JSON.parse(rawVal);
        if (!Array.isArray(a) || a.length === 0 || a.some((x) => typeof x !== 'string' || !/^ADR-\d{4}$/.test(x)) || new Set(a).size !== a.length) {
          throw Error();
        }
        m[k] = a;
      } catch {
        err('DOC010', rel, `${k} must be a non-empty JSON array of unique ADR-NNNN IDs`, i + 1);
      }
    } else {
      const v = unquoteScalar(rawVal);
      if (!/^[A-Za-z0-9-]+$/.test(v)) {
        err('DOC010', rel, `Invalid scalar for ${k}`, i + 1);
      } else {
        m[k] = v;
      }
    }
  }
  return { m, end };
}

function parseBody(lines, start, rel) {
  const headings = [];
  let fence = null;
  let comment = false;
  const prose = [];
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    if (fence) {
      if (new RegExp(`^ {0,3}${fence.char}{${fence.n},}\\s*$`).test(l)) fence = null;
      else if (l.trim()) prose.push(i + 1);
      continue;
    }
    if (comment) {
      if (l.includes('-->')) comment = false;
      continue;
    }
    if (/^\s*<!--/.test(l)) {
      if (!l.includes('-->')) comment = true;
      continue;
    }
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (f) {
      fence = { char: f[1][0], n: f[1].length };
      continue;
    }
    const h = /^(#{1,6}) +(.+?)\s*$/.exec(l);
    if (h) {
      headings.push({ level: h[1].length, text: h[2].replace(/ +#+$/, ''), line: i + 1 });
      continue;
    }
    if (/^ {0,3}(?:=+|-+)\s*$/.test(l) && i > start && lines[i - 1].trim() && !/^\s*[>|#]/.test(lines[i - 1])) {
      err('DOC011', rel, 'Setext headings are not supported; use ATX headings', i + 1);
    }
    if (/^\s*\{\{.*\}\}\s*$/.test(l) || /^\s*(?:TBD|TODO|待补充|待填写)\s*$/i.test(l)) {
      err('DOC012', rel, 'Unfilled template placeholder', i + 1);
    }
    if (l.trim()) prose.push(i + 1);
  }
  if (fence || comment) err('DOC011', rel, 'Unclosed fence or HTML comment');
  return { headings, prose };
}

function extractTablesInSection(lines, startLine, endLine) {
  const tables = [];
  let i = startLine;
  while (i < endLine) {
    const line = lines[i - 1] ?? '';
    if (line.trim().startsWith('|') && i + 1 <= endLine && /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[i] ?? '')) {
      const splitRow = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      const rows = [];
      let r = i + 2;
      while (r <= endLine && (lines[r - 1] ?? '').trim().startsWith('|')) {
        rows.push({ line: r, cells: splitRow(lines[r - 1]) });
        r++;
      }
      tables.push({ headerLine: i, headers, rows });
      i = r;
    } else {
      i++;
    }
  }
  return tables;
}

const records = new Map();
const ids = new Map();
const contractInvariants = new Map();
let skippedLegacy = 0;
const assetsRe = new RegExp(schema.scope.assetsPath);

for (const rel of files) {
  const digest = hashes.get(rel);
  if (Object.hasOwn(legacy, rel)) {
    if (digest === legacy[rel]) {
      skippedLegacy++;
      continue;
    }
    err('DOC002', rel, 'Legacy content changed: remove its manifest entry and migrate to schema v1');
  }
  const stat = fs.statSync(path.join(root, rel));
  if (assetsRe.test(rel)) {
    if (stat.size > schema.scope.assetMaxBytes) err('DOC003', rel, `Asset exceeds ${schema.scope.assetMaxBytes} bytes`);
    continue;
  }

  const type = Object.keys(schema.types).find((k) => new RegExp(schema.types[k].path).test(rel));
  if (!type) {
    err('DOC001', rel, 'Unknown document type or invalid filename');
    continue;
  }

  const spec = schema.types[type];
  const content = fs.readFileSync(path.join(root, rel), 'utf8');
  if (content.includes('\uFFFD')) err('DOC011', rel, 'Invalid UTF-8 or replacement character');
  if (stat.size > spec.maxBytes) err('DOC003', rel, `Size ${stat.size} exceeds ${spec.maxBytes} bytes; split by subject`);

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const meta = parseMetadata(lines, rel);
  if (!meta) continue;
  const { m, end } = meta;

  const lang = rel.endsWith('.en.md') ? 'en' : 'zh';
  for (const k of ['schema', 'id', 'type', 'status', 'lang', 'date']) {
    if (!m[k]) err('DOC010', rel, `Missing required field: ${k}`);
  }
  if (m.schema !== '1' || m.type !== type || m.lang !== lang || !spec.statuses.includes(m.status)) {
    err('DOC013', rel, 'schema/type/lang/status does not match path and policy');
  }
  if (m.date && !validDate(m.date)) err('DOC013', rel, `Invalid date: ${m.date}`);

  const stem = path.posix.basename(rel).replace(/(?:\.en)?\.md$/, '');
  const expectedId = type === 'adr'
    ? stem.slice(0, 8)
    : type === 'index'
      ? `index-${path.posix.dirname(rel).replace(/^\./, '').replaceAll('/', '-')}`
      : `${spec.idPrefix}${stem}`;
  if (m.id !== expectedId) err('DOC013', rel, `Expected id: ${expectedId}`);

  if (['plan', 'report', 'review'].includes(type)) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(stem)) err('DOC013', rel, 'Date-prefixed filename required');
    else if (stem.slice(0, 10) !== m.date) err('DOC013', rel, 'Filename date must match metadata date');
  }

  if (type === 'roadmap') {
    if (!m.as_of) err('DOC010', rel, 'Roadmap requires as_of date');
    else if (!validDate(m.as_of)) err('DOC013', rel, `Invalid as_of date: ${m.as_of}`);
    const expectedStatus = stem === 'current' ? 'current' : 'historical';
    if (m.status !== expectedStatus) err('DOC023', rel, `Roadmap ${stem} must have status: ${expectedStatus}`);
  } else if (m.as_of) {
    err('DOC013', rel, 'as_of is reserved for roadmap documents');
  }

  if (type === 'plan') {
    const bucket = rel.split('/')[2];
    const expectedBucket = schema.relations.planDirectoryByStatus[m.status];
    if (bucket !== expectedBucket) err('DOC020', rel, `Status ${m.status} belongs in plans/${expectedBucket}/`);
    if (!m.acceptance || !['pending', 'accepted', 'rejected', 'not-required'].includes(m.acceptance)) {
      err('DOC020', rel, 'Plan requires valid acceptance status (pending/accepted/rejected/not-required)');
    }
    if (m.status === 'completed') {
      if (!['accepted', 'not-required'].includes(m.acceptance)) {
        err('DOC020', rel, 'Completed plan requires acceptance: accepted or not-required');
      }
      if (!m.closure_report || !/^report-\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(m.closure_report)) {
        err('DOC020', rel, 'Completed plan requires valid closure_report ID');
      }
    }
  } else if (m.acceptance || m.closure_report) {
    err('DOC013', rel, 'acceptance and closure_report are reserved for plans');
  }

  if (spec.baseline) {
    if (!sha1Re.test(m.baseline ?? '') || !['pass', 'pass-with-limitations', 'fail', 'blocked', 'not-run'].includes(m.result)) {
      err('DOC021', rel, 'Report/review requires 40-char baseline SHA and valid result');
    }
  } else if (m.baseline || m.result) {
    err('DOC013', rel, 'baseline/result metadata reserved for reports and reviews');
  }

  if (type === 'adr') {
    if (lang !== 'zh') err('DOC013', rel, 'ADR must be canonical Chinese (zh)');
    if ((m.status === 'superseded') !== Boolean(m.superseded_by?.length)) {
      err('DOC022', rel, 'Superseded ADR requires superseded_by; other statuses must not set it');
    }
  } else if (m.supersedes || m.superseded_by || m.amends || m.amended_by) {
    err('DOC013', rel, 'supersedes/superseded_by/amends/amended_by are ADR-only');
  }

  if (lang === 'zh' && m.source_sha256) err('DOC013', rel, 'source_sha256 is translation-only');
  if (lang === 'en' && !sha256Re.test(m.source_sha256 ?? '')) err('DOC010', rel, 'English translation requires 64-char source_sha256');

  const { headings, prose } = parseBody(lines, end + 1, rel);
  const h1 = headings.filter((h) => h.level === 1);
  if (h1.length !== 1 || headings[0]?.level !== 1 || prose.some((n) => n < (h1[0]?.line ?? 0)) || /\{\{|\}\}/.test(h1[0]?.text ?? '')) {
    err('DOC011', rel, 'Exactly one real H1 must start the body');
  }
  for (let i = 1; i < headings.length; i++) {
    if (headings[i].level > headings[i - 1].level + 1) {
      err('DOC011', rel, 'Heading level skipped', headings[i].line);
    }
  }

  // DOC014: Required + optional H2 ordered subsequence validation
  const h2 = headings.filter((h) => h.level === 2);
  const allowedOrder = spec.sections.map((s) => s[lang]);
  const requiredSet = new Set(spec.sections.filter((s) => s.required).map((s) => s[lang]));

  let cursor = -1;
  let orderValid = true;
  const seenH2 = new Set();
  for (const h of h2) {
    const idx = allowedOrder.indexOf(h.text);
    if (idx < 0 || seenH2.has(h.text) || idx <= cursor) {
      orderValid = false;
      err('DOC014', rel, `Unexpected, duplicate, or out-of-order H2 "${h.text}". Allowed sequence: ${allowedOrder.join(' -> ')}`, h.line);
      break;
    }
    seenH2.add(h.text);
    cursor = idx;
  }
  if (orderValid) {
    for (const reqName of requiredSet) {
      if (!seenH2.has(reqName)) {
        err('DOC014', rel, `Missing required H2: "${reqName}"`);
      }
    }
  }

  for (let i = 0; i < h2.length; i++) {
    const nextLine = h2[i + 1]?.line ?? Infinity;
    if (!prose.some((n) => n > h2[i].line && n < nextLine)) {
      err('DOC012', rel, `Empty section: ${h2[i].text}`, h2[i].line);
    }
  }

  const tables = new Map();
  for (let i = 0; i < h2.length; i++) {
    const nextLine = h2[i + 1]?.line ?? lines.length + 1;
    tables.set(h2[i].line, extractTablesInSection(lines, h2[i].line + 1, nextLine - 1));
  }
  const r = { rel, type, m, spec, digest, headings, h2, tables, lang };
  records.set(rel, r);
  if (m.id) {
    const prior = ids.get(`${m.id}:${lang}`);
    if (prior) err('DOC015', rel, `Duplicate logical id: ${prior.rel}`);
    else ids.set(`${m.id}:${lang}`, r);
  }
}

// Cross-document & specialized checks
for (const r of records.values()) {
  const { rel, m, spec, type, headings, h2, lang } = r;

  if (type === 'target') {
    const version = Number(/-v(\d+)$/.exec(m.id ?? '')?.[1]);
    if (!Number.isSafeInteger(version)) err('DOC040', rel, 'Invalid target revision');
    if (m.status === 'draft' ? m.freeze_base : !sha1Re.test(m.freeze_base ?? '')) {
      err('DOC040', rel, 'Only frozen and historical targets require a 40-char freeze_base');
    }
    if (version === 1) {
      if (m.previous_target) err('DOC040', rel, 'First revision cannot have a predecessor');
    } else {
      const prior = records.get(rel.replace(/-v\d+\.md$/, `-v${version - 1}.md`));
      if (!prior || !['frozen', 'historical'].includes(prior.m.status)
          || !m.previous_target || prior.m.id !== m.previous_target
          || (m.status !== 'draft' && prior.m.status !== 'historical')) {
        err('DOC040', rel, 'Expected previous target in same family, retired before new freeze');
      }
    }
  } else if (m.freeze_base || m.previous_target) {
    err('DOC013', rel, 'freeze_base and previous_target are reserved for targets');
  }

  // Plan closure_report existence
  if (type === 'plan' && m.status === 'completed' && m.closure_report) {
    if (!ids.has(`${m.closure_report}:${lang}`) && !ids.has(`${m.closure_report}:zh`)) {
      err('DOC020', rel, `closure_report not found: ${m.closure_report}`);
    }
  }

  // Bilingual checks
  const peer = m.lang === 'en' ? rel.replace(/\.en\.md$/, '.md') : rel.replace(/\.md$/, '.en.md');
  if (m.lang === 'en' || spec.pair || files.has(peer)) {
    const other = records.get(peer);
    if (!other) {
      err('DOC030', rel, `Missing schema-valid counterpart: ${peer}`);
    } else if (m.lang === 'en') {
      if (m.source_sha256 !== other.digest) {
        err('DOC031', rel, 'Translation source_sha256 differs from canonical Chinese bytes');
      }
      for (const k of ['id', 'type', 'status', 'date', 'baseline', 'result']) {
        if (m[k] !== other.m[k]) err('DOC030', rel, `Translation metadata differs: ${k}`);
      }
      if (JSON.stringify(headings.map((h) => h.level)) !== JSON.stringify(other.headings.map((h) => h.level))) {
        err('DOC030', rel, 'Translation heading structure differs');
      }
    }
  }

  // ADR reciprocity (supersedes/superseded_by and amends/amended_by)
  if (type === 'adr') {
    for (const targetId of m.supersedes ?? []) {
      if (targetId === m.id) { err('DOC022', rel, 'ADR cannot supersede itself'); continue; }
      const target = ids.get(`${targetId}:zh`);
      if (!target) err('DOC022', rel, `Superseded ADR not found: ${targetId}`);
      else if (target.m.status !== 'superseded' || !(target.m.superseded_by ?? []).includes(m.id)) {
        err('DOC022', rel, `ADR ${targetId} must have status: superseded and superseded_by: ["${m.id}"]`);
      }
    }
    for (const srcId of m.superseded_by ?? []) {
      if (srcId === m.id) { err('DOC022', rel, 'ADR cannot be superseded_by itself'); continue; }
      const src = ids.get(`${srcId}:zh`);
      if (!src || !(src.m.supersedes ?? []).includes(m.id)) {
        err('DOC022', rel, `Superseding ADR ${srcId} must declare supersedes: ["${m.id}"]`);
      }
    }
    for (const targetId of m.amends ?? []) {
      if (targetId === m.id) { err('DOC022', rel, 'ADR cannot amend itself'); continue; }
      const target = ids.get(`${targetId}:zh`);
      if (!target) err('DOC022', rel, `Amended ADR not found: ${targetId}`);
      else if (!(target.m.amended_by ?? []).includes(m.id)) {
        err('DOC022', rel, `ADR ${targetId} must declare amended_by: ["${m.id}"]`);
      }
    }
    for (const srcId of m.amended_by ?? []) {
      if (srcId === m.id) { err('DOC022', rel, 'ADR cannot be amended_by itself'); continue; }
      const src = ids.get(`${srcId}:zh`);
      if (!src || !(src.m.amends ?? []).includes(m.id)) {
        err('DOC022', rel, `Amending ADR ${srcId} must declare amends: ["${m.id}"]`);
      }
    }
  }

  // DOC023: Roadmap validation
  if (type === 'roadmap') {
    const expectedCols = schema.relations.milestoneTableColumns[lang];
    const rmIdRe = new RegExp(schema.relations.milestoneIdPattern);
    const seenRm = new Set();
    const targetTitles = new Set([
      lang === 'zh' ? '当前里程碑' : 'Current milestones',
      lang === 'zh' ? '后续路线' : 'Future roadmap',
    ]);
    for (let i = 0; i < h2.length; i++) {
      if (!targetTitles.has(h2[i].text)) continue;
      const sectionTables = r.tables.get(h2[i].line);
      for (const tbl of sectionTables) {
        if (JSON.stringify(tbl.headers) !== JSON.stringify(expectedCols)) {
          err('DOC023', rel, `Roadmap table columns must be: ${expectedCols.join(' | ')}`, tbl.headerLine);
          continue;
        }
        for (const row of tbl.rows) {
          if (row.cells.length !== expectedCols.length) {
            err('DOC023', rel, 'Roadmap row column count mismatch', row.line);
            continue;
          }
          const [rmId, , rmStatus, rmPrio, planCell] = row.cells;
          if (!rmIdRe.test(rmId)) err('DOC023', rel, `Invalid milestone ID: ${rmId}`, row.line);
          else if (seenRm.has(rmId)) err('DOC023', rel, `Duplicate milestone ID in roadmap: ${rmId}`, row.line);
          else seenRm.add(rmId);

          if (!schema.relations.milestoneStatuses.includes(rmStatus)) {
            err('DOC023', rel, `Invalid milestone status: ${rmStatus}`, row.line);
          }
          if (!schema.relations.milestonePriorities.includes(rmPrio)) {
            err('DOC023', rel, `Invalid milestone priority: ${rmPrio}`, row.line);
          }

          // Check linked plan status consistency in current roadmap
          if (m.status === 'current') {
            const linkMatches = [...planCell.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)];
            if (rmStatus === 'completed' && linkMatches.length === 0) {
              err('DOC023', rel, `Completed milestone ${rmId} must link to its plan`, row.line);
            }
            for (const lm of linkMatches) {
              const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), lm[1]));
              const linkedPlan = records.get(targetRel);
              if (!linkedPlan && !Object.hasOwn(legacy, targetRel)) {
                err('DOC023', rel, `Linked plan not found: ${targetRel}`, row.line);
              } else if (linkedPlan && linkedPlan.type === 'plan') {
                if (rmStatus === 'completed' && linkedPlan.m.status !== 'completed') {
                  err('DOC023', rel, `${rmId} is completed but linked plan ${targetRel} is ${linkedPlan.m.status}`, row.line);
                }
              }
            }
          }
        }
      }
    }
  }

  // DOC024: Contract verification map validation
  if (type === 'contract') {
    const mapTitle = lang === 'zh' ? '验证映射' : 'Verification map';
    const expectedCols = schema.relations.contractVerificationColumns[lang];
    const invRe = new RegExp(schema.relations.contractInvariantIdPattern);
    const mapIdx = h2.findIndex((h) => h.text === mapTitle);
    if (mapIdx >= 0) {
      const mapTables = r.tables.get(h2[mapIdx].line);
      if (mapTables.length === 0) {
        err('DOC024', rel, 'Contract verification map must contain a Markdown table', h2[mapIdx].line);
      }
      for (const tbl of mapTables) {
        if (JSON.stringify(tbl.headers) !== JSON.stringify(expectedCols)) {
          err('DOC024', rel, `Contract table columns must be: ${expectedCols.join(' | ')}`, tbl.headerLine);
          continue;
        }
        for (const row of tbl.rows) {
          if (row.cells.length !== expectedCols.length) {
            err('DOC024', rel, 'Contract row column count mismatch', row.line);
            continue;
          }
          const [invId, , implCell, testCell, evStatus] = row.cells;
          if (!invRe.test(invId)) {
            err('DOC024', rel, `Invalid invariant ID: ${invId}`, row.line);
          } else {
            const key = `${invId}:${lang}`;
            const prior = contractInvariants.get(key);
            if (prior && prior !== rel) err('DOC024', rel, `Duplicate invariant ID ${invId} (also in ${prior})`, row.line);
            else contractInvariants.set(key, rel);
          }
          if (!schema.relations.evidenceStatuses.includes(evStatus)) {
            err('DOC024', rel, `Invalid evidence status: ${evStatus}`, row.line);
          }
          for (const cell of [implCell, testCell]) {
            for (const lm of cell.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
              const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), lm[1]));
              if (!targetRel.startsWith('..') && !fs.existsSync(path.join(root, targetRel))) {
                err('DOC024', rel, `Referenced source/test file does not exist: ${targetRel}`, row.line);
              }
            }
          }
        }
      }
    }
  }
}

if (args.includes('--json')) {
  console.log(JSON.stringify({ checked: records.size, skippedLegacy, errors }, null, 2));
} else if (errors.length) {
  for (const e of errors) console.error(`${e.file}:${e.line} [${e.rule}] ${e.message}`);
  console.error(`Failed: ${errors.length} error(s) across ${records.size} checked document(s) (${skippedLegacy} legacy skipped).`);
} else {
  console.log(`Passed: ${records.size} checked document(s) (${skippedLegacy} legacy skipped).`);
}
process.exitCode = errors.length ? 1 : 0;
