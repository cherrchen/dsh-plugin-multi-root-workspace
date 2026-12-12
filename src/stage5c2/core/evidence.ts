// @ts-nocheck
/**
 * Evidence recorder for SP-27 runs (protocol-round4.md §3 layout).
 *
 * Writes run.json / assertions.json / summary.txt plus logs/ and snapshots/ and
 * records sha256 for every referenced file. Nothing here is product code.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

export function hashFile(path) {
  return sha256(readFileSync(path));
}

export function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

export class EvidenceRun {
  constructor({ experiment, runId, outDir, runtime = {}, candidate = 'r4-shared-core' }) {
    this.experiment = experiment;
    this.runId = runId;
    this.outDir = outDir;
    this.candidate = candidate;
    this.runtime = runtime;
    this.startedAt = new Date().toISOString();
    this.assertions = [];
    this.notes = [];
    for (const sub of ['logs', 'snapshots', 'screens', 'fixtures']) {
      mkdirSync(join(outDir, sub), { recursive: true });
    }
  }

  log(name, content) {
    const path = join(this.outDir, 'logs', name.endsWith('.log') ? name : name + '.log');
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
    return relative(process.cwd(), path);
  }

  snapshot(name, value) {
    const path = join(this.outDir, 'snapshots', name.endsWith('.json') ? name : name + '.json');
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
    return relative(process.cwd(), path);
  }

  note(text) { this.notes.push(text); }

  record(assertion) {
    const base = {
      assertionId: assertion.assertionId,
      previousAssertions: assertion.previousAssertions ?? [],
      candidateId: this.candidate,
      lane: assertion.lane ?? 'macOS-arm64/POSIX/PROCESS',
      runId: this.runId,
      runtime: { node: process.version, dsh: '0.2.2-rc.5', tuiSourceCommit: 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0', os: process.platform + ' ' + process.arch, ...this.runtime },
      artifactSha256: [],
      sharedCoreSha256: null,
      schema: assertion.schema ?? { identity: 1, authority: 1, index: 1 },
      protocol: assertion.protocol ?? 1,
      expected: assertion.expected ?? '',
      observed: assertion.observed ?? '',
      sideEffects: assertion.sideEffects ?? '',
      exitCode: assertion.exitCode ?? 0,
      verdict: assertion.verdict ?? 'NOT_RUN',
      reproVerdict: assertion.reproVerdict ?? null,
      evidence: [],
      limitations: assertion.limitations ?? [],
      details: assertion.details ?? {},
    };
    this.assertions.push(base);
    return base;
  }

  finish({ verdict, summaryLines = [] } = {}) {
    const finishedAt = new Date().toISOString();
    const files = walkFiles(this.outDir).filter((path) => !path.endsWith('run.json') && !path.endsWith('assertions.json') && !path.endsWith('summary.txt'));
    const hashes = files.map((path) => ({ path: relative(process.cwd(), path), sha256: hashFile(path) }));
    const run = {
      runId: this.runId,
      experiment: this.experiment,
      candidateId: this.candidate,
      startedAt: this.startedAt,
      finishedAt,
      os: { platform: process.platform, arch: process.arch, release: process.getSystemVersion ? process.getSystemVersion() : '' },
      runtime: this.runtime,
      coreVersion: '4.0.0-min',
      sharedCoreSha256: null,
      verdict,
      assertions: this.assertions.map((item) => ({ assertionId: item.assertionId, verdict: item.verdict })),
      notes: this.notes,
      files: hashes,
    };
    writeFileSync(join(this.outDir, 'run.json'), JSON.stringify(run, null, 2) + '\n');
    writeFileSync(join(this.outDir, 'assertions.json'), JSON.stringify({ runId: this.runId, assertions: this.assertions }, null, 2) + '\n');
    const summary = [
      'runId=' + this.runId,
      'experiment=' + this.experiment,
      'candidate=' + this.candidate,
      'verdict=' + verdict,
      ...this.assertions.map((item) => item.assertionId + '=' + item.verdict),
      ...summaryLines,
      ...this.notes,
    ].join('\n') + '\n';
    writeFileSync(join(this.outDir, 'summary.txt'), summary);
    return run;
  }
}
