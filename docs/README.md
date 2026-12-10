# 设计与规划索引

> **版本说明（v0.3.0）**：本目录收录的开发计划与里程碑验证证据均对应 **`v0.2.x`（TS + Python 双进程架构）**，保留作历史设计与评审决议归档（含 M9 兼容口径等既有约束）。当前 `v0.3.0` 单进程 TypeScript/Bun 精简架构的说明见 [README.md](../README.md)、[plugin/README.md](../plugin/README.md) 与 [CHANGELOG.md](../CHANGELOG.md)。

更新日期：2026-11-01。旧 R1～R4 完整路线图已废止；后续开发采用 E1 → E2 → E3，已完成能力和历史证据继续保留。

本轮增量见[探索触发与决策负担开发计划](<./Exploration activation and decision overhead development plan.md>)及[交付验证](./evidence/exploration-activation/README.md)。

## 当前生效

- [研究探索与多路线管理设计](<./Exploration and multi-route management design.md>)：设计语义。
- [当前开发路线图](<./Remediation roadmap auto-research-opencode.md>)：E1、E2、E3 的交付范围。
- [当前实施计划](<./Remediation implementation plan auto-research-opencode.md>)：工作包和依赖。
- [E1/E2 详细开发计划](<./E1 E2 detailed development plan auto-research-opencode.md>)：接口、事务与验收。
- [E3 详细开发计划](<./E3 detailed development plan auto-research-opencode.md>)：多范围、预算、异步比较、组合与结项。
- [提示缓存重启计划](<./Prompt cache stabilization development plan.md>)：基于原始分析，先做默认关闭的 TypeScript 上下文放置优化；旧 WP-00～WP-08 开发方案已撤回。当前默认已改为 `"tail"`，见[默认变更记录](./evidence/context-cache/default-tail/README.md)。
- [PR #35 评审修复计划](<./Prompt cache PR 35 review remediation plan.md>)：修复数组所有权和测试缺口，核实辅助请求与推理转发，并限定 tail 模式的等待收尾；渲染器重构继续延后。

E1／E2／E3 已接入开发源码并通过工程回归；[E3 验证记录](./evidence/e3-multiroute/README.md)区分本地工程、隔离宿主与真实模型效果。真实模型配对效果仍未验证；严格确认性验证不属于本轮范围。

## 验证与历史

- [E1 工程验证](./evidence/e1-exploration/README.md) 与 [E2 工程验证](./evidence/e2-conclusion/README.md)。
- [上下文实施记录](./evidence/r1-context/README.md)、[写入及运行时实施记录](./evidence/r2-runtime/README.md) 与 [R2 开发记录](<./R2 development plan auto-research-opencode.md>)。[科研上下文放置冒烟记录](./evidence/context-cache/README.md) 记录了 `contextPlacement: "tail"` 的假宿主与隔离宿主工程验证，[真实 API 配对记录](./evidence/context-cache/step3/README.md) 记录一次 `system`/`tail` 的真实模型对比；[默认变更记录](./evidence/context-cache/default-tail/README.md)说明后续四组本地观察与改为默认 `"tail"` 的决定，保留显式 `"system"` 回切与现有限制。
- [运行控制验证](./evidence/runtime-control/README.md) 与 [协调者边界验证](./evidence/runtime-control/round2/README.md)。
- [匿名历史核验摘要](./evidence/exploration-20261101/public-summary.json) 与 [已废止路线图归档](./archive/README.md)。

原始本地评审和真实项目记录保留在本地，不随公开仓库分发。
