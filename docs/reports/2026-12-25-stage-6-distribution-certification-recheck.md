---
schema: 1
id: report-2026-12-25-stage-6-distribution-certification-recheck
type: report
status: recorded
lang: zh
date: 2026-12-25
baseline: 3106e51af72ade97fe92b66d70d39627fcd36181
result: pass-with-limitations
---

# S6-6 三平台正式认证复验与维护者复审材料

## 范围与结论

[候选 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51635291883) 16/16 个作业成功，含最终 gate。重构分支的 `dsh-0.2.2-rc.5` 正式认证通过，11/11 目标、215/215 槽位。按维护者要求，[计划](../plans/completed/2026-12-21-stage-6-distribution-certification-plan.md)保留 pending，等待本人复审。

## 验证环境

候选 `3106e51af72ade97fe92b66d70d39627fcd36181`，树 `a74a3626f4501772982906f193f9b30523e2aa92`。GitHub Actions 手动触发，四个系统镜像验证 Node 24.9.0，另有 Node 26.13.1 基线、三平台 Authority、安全检查和原生认证。TUI 为 0.20.2，来源证明见各分片的 `tui-provenance.json`。报告提交与受测候选分开。

## 结果与证据

[上轮 CI](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/51612302756) 在 Windows 对不存在的固定短路径调用 realpath，macOS 的 ACC-HOST-004 未证明未知端点与多余参数的拒绝。候选改用真实临时目录，并将 [TUI 拒绝探测](../../scripts/lib/certification-drivers/tui.mjs)安排在设置和对话框之前，要求根列表计数与条目一致。原记录不足以唯一确定 macOS 失败原因。本地 42 项专项测试及类型检查通过。

| 分片 | Web | Desktop | TUI | CLI | 封存记录 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Linux | 22/22 | 范围外 | 21/21 | 18/18 | 143 |
| macOS | 21/21 | 18/18 | 21/21 | 15/15 | 120 |
| Windows | 23/23 | 17/17 | 20/20 | 19/19 | 131 |

三份 `stage-exit.json` 均 PASS，41/41 条到期映射和 1/1 条新增入口已解析，共享断言 3/3，运行义务 5/5、测试 8/8。合并后能力六关通过，6 项 SUPPORTED，30 个上下文、394 条证据与 394 条链接，未验证来源提升数为零。三平台双包均与候选逐字节一致。

| 文件 | SHA-256 |
| --- | --- |
| scoped.tgz | `e4ec1bb5ef719b3c520e0ccd4fbb624ba9cad09b140fa888b8f70af43049442a` |
| alias.tgz | `89952704e701abc934aa5ca018c5392c3bbfa415138668a1473e338c2a8c8d3f` |
| s66-coverage.json | `cb274220382aa95034932d2ef2bf31bc3bfaa76ccc1d89eb649b36039f1d659b` |

在已安装依赖的干净候选检出中复取并运行[汇总校验](../../scripts/ci/verify-s66-evidence.mjs)。本地重算与 CI 汇总逐字节一致。

```sh
set -eu
test "$(git rev-parse HEAD)" = 3106e51af72ade97fe92b66d70d39627fcd36181
d=$(mktemp -d)
gh run download 51635291883 -p 's66-evidence-*' -D "$d/shards"
gh run download 51635291883 -n s66-coverage -D "$d/upstream"
gh run download 51635291883 -n s66-candidate -D "$d/candidate"
GITHUB_SHA=$(git rev-parse HEAD) node scripts/ci/verify-s66-evidence.mjs "$d/shards" \
  --profile dsh-0.2.2-rc.5 --aggregate "$d/local.json" --require-certified
cmp "$d/local.json" "$d/upstream/s66-coverage.json"
for shard in "$d"/shards/*; do
  cmp "$d/candidate/scoped.tgz" "$shard/scoped.tgz"
  cmp "$d/candidate/alias.tgz" "$shard/alias.tgz"
done
```

## 限制与未验证项

独立的 `acceptance:evidence` 仍为 NOT_RUN，0/287、certification=false。分片只覆盖各自平台，正式认证以联合结果为准。未执行 full 19 目标、559 槽位，Linux Desktop 不在本次范围。没有改变兼容范围、发布状态或验收登记。

## 后续事项

CI 制品按七天保留，最早于 2026-12-31 17:36 UTC 到期。随复审材料另交本地归档，含候选、三个分片、汇总、重算输出和作业清单。解压后可将 d 指向解压目录，跳过下载步骤。

维护者复审时请核对上述范围与独立验收登记的差异。若批准关闭，需处理[末阶段登记校验](../../scripts/lib/acceptance-migration.mjs)要求 accepted 严格早于 current 的约束，并将到期映射与新增入口固定到受测候选，保留回归检查。
