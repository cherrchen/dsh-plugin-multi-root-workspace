import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const checker = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/check-docs-format.mjs');
const sha = (s) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-docs-v2-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runCheck(dir, extra = []) {
  try {
    const out = execFileSync(process.execPath, [checker, '--root', dir, '--json', ...extra], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, ...JSON.parse(out) };
  } catch (e) {
    return { code: e.status, ...JSON.parse(e.stdout) };
  }
}

test('valid architecture with optional H2s omitted and quoted date', () => {
  const dir = makeRepo({
    'docs/architecture/root-guard.md': `---
schema: 1
id: arch-root-guard
type: architecture
status: current
lang: zh
date: "2026-12-07"
---

# 根目录守卫架构

## 职责与边界

负责验证工作区附加根目录的读写边界。

## 组件与依赖

依赖路径规范化模块。

## 数据流与生命周期

在会话启动时加载并校验。

## 代码与验证入口

参见 \`src/root-guard.ts\`。
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 0);
  assert.equal(res.errors.length, 0);
});

test('tombstone status is accepted for an archived current-type document', () => {
  const dir = makeRepo({
    'docs/architecture/root-guard-tombstone.md': `---
schema: 1
id: arch-root-guard-tombstone
type: architecture
status: tombstone
lang: zh
date: 2026-12-08
---

# 历史根目录守卫架构

## 职责与边界

已归档的重定向页。

## 组件与依赖

旧正文由固定提交追溯。

## 数据流与生命周期

不再承载当前实现。

## 代码与验证入口

见历史归档索引。
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 0);
  assert.equal(res.errors.length, 0);
});

test('missing required H2 or out-of-order optional H2 fails DOC014', () => {
  const dir = makeRepo({
    'docs/architecture/bad-order.md': `---
schema: 1
id: arch-bad-order
type: architecture
status: current
lang: zh
date: 2026-12-07
---

# 错误顺序

## 职责与边界

内容。

## 兼容性与限制

把可选章节放到了组件前面。

## 组件与依赖

内容。

## 数据流与生命周期

内容。

## 代码与验证入口

内容。
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 1);
  assert.ok(res.errors.some((e) => e.rule === 'DOC014'));
});

test('agent note does not require English counterpart', () => {
  const dir = makeRepo({
    '.agent/note/windows-acl.md': `---
schema: 1
id: note-windows-acl
type: note
status: current
lang: zh
date: 2026-12-07
---

# Windows ACL 注意事项

## 适用场景

处理 Windows 沙箱权限时。

## 非显然事实

条件 ACE 需要显式令牌属性。

## 验证与来源

见内部测试记录。
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 0);
});

test('ADR supports 20 KiB content and amends reciprocity', () => {
  const bigBody = '决定内容。'.repeat(1200); // ~18 KB, passes 24 KiB limit
  const dir = makeRepo({
    'docs/decisions/ADR-0001-base.md': `---
schema: 1
id: ADR-0001
type: adr
status: accepted
lang: zh
date: 2026-12-01
amended_by: ["ADR-0002"]
---

# 基础决策

## 背景

背景描述。

## 决策

${bigBody}

## 备选方案

方案 A 与 B。

## 后果

影响范围可控。
`,
    'docs/decisions/ADR-0002-patch.md': `---
schema: 1
id: ADR-0002
type: adr
status: accepted
lang: zh
date: 2026-12-07
amends: ["ADR-0001"]
---

# 部分修订

## 背景

补充 Windows 场景。

## 决策

局部修订规则。

## 备选方案

备选说明。

## 后果

局部影响。
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 0);
});

test('roadmap DOC023 catches completed milestone linked to blocked plan', () => {
  const dir = makeRepo({
    'docs/plans/active/2026-12-07-fix-acl.md': `---
schema: 1
id: plan-2026-12-07-fix-acl
type: plan
status: blocked
lang: zh
date: 2026-12-07
acceptance: pending
---

# 修复 ACL

## 目标与范围

修复条件权限。

## 基线与非目标

基线 v0.1.26。

## 任务与依赖

任务列表。

## 验收与验证

单测验证。

## 收尾

阻塞中。
`,
    'docs/roadmap/current.md': `---
schema: 1
id: roadmap-current
type: roadmap
status: current
lang: zh
date: 2026-12-07
as_of: 2026-12-07
---

# 当前路线图

## 目标与范围

重构基线准备。

## 当前里程碑

| ID | 阶段 | 状态 | 优先级 | 计划 | 证据或下一步 |
| --- | --- | --- | --- | --- | --- |
| RM-0001 | P0 | completed | P0 | [计划](../plans/active/2026-12-07-fix-acl.md) | 等待验证 |
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 1);
  assert.ok(res.errors.some((e) => e.rule === 'DOC023' && e.message.includes('blocked')));
});

test('contract DOC024 validates table, INV IDs, and source links', () => {
  const dir = makeRepo({
    'src/guard.ts': 'export const ok = true;\n',
    'tests/guard.test.ts': 'export const tested = true;\n',
    'docs/contracts/root-access.md': `---
schema: 1
id: contract-root-access
type: contract
status: current
lang: zh
date: 2026-12-07
---

# 根目录访问合同

## 范围

所有附加根目录。

## 行为合同

INV-ROOT-001：只读根禁止写入。

## 拒绝与失效

越界路径直接拒绝。

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-ROOT-001 | 拒绝只读根写入 | [guard.ts](../../src/guard.ts) | [guard.test.ts](../../tests/guard.test.ts) | verified |
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 0);

  // Missing source file fails DOC024
  fs.unlinkSync(path.join(dir, 'src/guard.ts'));
  const resMissing = runCheck(dir);
  assert.equal(resMissing.code, 1);
  assert.ok(resMissing.errors.some((e) => e.rule === 'DOC024'));
});

test('completed plan requires closure_report and accepted/not-required', () => {
  const dir = makeRepo({
    'docs/plans/completed/2026-12-07-done.md': `---
schema: 1
id: plan-2026-12-07-done
type: plan
status: completed
lang: zh
date: 2026-12-07
acceptance: pending
---

# 已完成计划

## 目标与范围

范围。

## 基线与非目标

基线。

## 任务与依赖

任务。

## 验收与验证

验收。

## 收尾

完成。
`,
  });
  const res = runCheck(dir);
  assert.equal(res.code, 1);
  assert.ok(res.errors.some((e) => e.rule === 'DOC020'));
});

test('legacy ratchet is deletion-only and rejects edits', () => {
  const legacyContent = '# Old unstructured doc\n';
  const dir = makeRepo({
    'docs/architecture/old.md': legacyContent,
    '.agent/docs-policy/legacy.json': JSON.stringify({
      version: 1,
      entries: { 'docs/architecture/old.md': sha(legacyContent) },
    }),
  });
  assert.equal(runCheck(dir).code, 0);

  fs.writeFileSync(path.join(dir, 'docs/architecture/old.md'), '# Edited old doc\n', 'utf8');
  const resEdited = runCheck(dir);
  assert.equal(resEdited.code, 1);
  assert.ok(resEdited.errors.some((e) => e.rule === 'DOC002'));
});

test('inventory hashes a multi-chunk asset without retaining it in validation', () => {
  const dir = makeRepo({});
  fs.mkdirSync(path.join(dir, 'docs/assets'), { recursive: true });
  const asset = Buffer.alloc(2 * 1024 * 1024, 0x61);
  fs.writeFileSync(path.join(dir, 'docs/assets/large.png'), asset);
  const inventory = JSON.parse(execFileSync(process.execPath, [checker, '--root', dir, '--inventory'], { encoding: 'utf8' }));
  assert.equal(inventory.entries['docs/assets/large.png'], sha(asset));
  const res = runCheck(dir);
  assert.equal(res.code, 0);
  assert.equal(res.checked, 0);
});

test('symlink failures are reported before document validation', () => {
  const dir = makeRepo({ 'docs/README.md': '# Docs\n' });
  fs.symlinkSync(path.join(dir, 'docs/README.md'), path.join(dir, 'docs/link.md'));
  const res = runCheck(dir);
  assert.equal(res.code, 1);
  assert.ok(res.errors.some((e) => e.rule === 'DOC001' && e.file === 'docs/link.md'));
});

test('cross-document diagnostics keep locations across many documents', () => {
  const files = {};
  for (let i = 0; i < 40; i++) {
    files[`docs/architecture/doc-${i}.md`] = '---\nschema: 1\nid: inv-architecture\n---\n# Missing fields\n';
  }
  const dir = makeRepo(files);
  const res = runCheck(dir);
  assert.equal(res.code, 1);
  assert.equal(res.errors.filter((e) => e.rule === 'DOC015').length, 39);
  assert.ok(res.errors.some((e) => e.file === 'docs/architecture/doc-39.md'));
});

function targetFixture(version, state, extra = '') {
  return `---
schema: 1
id: target-safety-v${version}
type: target
status: ${state}
lang: zh
date: 2026-12-12
${extra}---

# 安全规格

## 范围与依据

执行准入。

## 目标规格

提交后重验。

## 失效与限制

失权拒绝。

## 验证与追踪

VOR-01。
`;
}

test('target revisions carry the accepted baseline and a unique predecessor', () => {
  const base = `freeze_base: ${'a'.repeat(40)}\n`;
  const prev = 'previous_target: target-safety-v1\n';
  for (const owner of ['contracts', 'architecture']) {
    const first = `docs/target/${owner}/safety-v1.md`;
    const next = `docs/target/${owner}/safety-v2.md`;
    const frozen = targetFixture(1, 'frozen', base);
    for (const files of [
      { [first]: targetFixture(1, 'draft') },
      { [first]: frozen, [next]: targetFixture(2, 'draft', prev) },
      { [first]: targetFixture(1, 'historical', base), [next]: targetFixture(2, 'frozen', base + prev) },
    ]) assert.deepEqual(runCheck(makeRepo(files)).errors, []);
    for (const files of [
      { [first]: targetFixture(1, 'current') },
      { [first]: targetFixture(1, 'draft', base) },
      { [first]: targetFixture(1, 'historical') },
      { [first]: targetFixture(1, 'frozen', 'freeze_base: short\n') },
      { [next]: targetFixture(2, 'draft', prev) },
      { [first]: frozen, [next]: targetFixture(2, 'draft', 'previous_target: target-other-v1\n') },
      { [first]: frozen, [next]: targetFixture(2, 'frozen', base + prev) },
      { [`docs/${owner}/safety-v1.md`]: targetFixture(1, 'draft') },
      { [first]: targetFixture(1, 'draft').replace('## 目标规格', '## 非法章节') },
      { [first]: targetFixture(1, 'draft') + 'x'.repeat(24576) },
    ]) assert.notEqual(runCheck(makeRepo(files)).code, 0);
  }
});
