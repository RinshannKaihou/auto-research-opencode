# auto-research-opencode · 插件工作机制

发布版本 v0.3.0（2026-12-10，实验版本）。安装、命令总览与环境要求见仓库根目录 [README.md](../README.md)；本文件说明单进程 TypeScript/Bun 架构、10 个研究工具与核心运行机制。

## 单进程架构

- **Server 插件（`index.ts`）**：在 OpenCode V2 宿主进程内直接通过 `bun:sqlite` 同步 `BEGIN IMMEDIATE` 事务操作 `<项目>/.research/ledger.sqlite3`（Schema v2，14 张表，WAL 模式），不再派生 Python 子进程或维护 stdio JSONL RPC。
- **TUI 插件（`tui.tsx`）**：仅通过 `rpc.ts` 的 `command` / `session` / `board` 三个 RPC 方法和 `changed` 事件与 Server 通信，提供会话右侧栏、输入框上方状态条和全屏 3 视图只读看板。
- **非研究会话零干扰**：未关联研究项目的会话，context 钩子仅隐藏本插件的 `research_*` 工具，不改动系统提示、历史消息和任何原生工具。

## 10 个正交模型工具

| 角色 | 开放工具 |
|---|---|
| **主协调（`main`）** | 原生仅 `read` / `glob` / `grep` + `research_propose`、`research_dispatch`、`research_wait`（支持 `ask_user` 提问暂停）、`research_conclude`、`research_publish`、`research_record`、`research_query` |
| **节点执行（`node`）** | 宿主常规读写与命令工具（屏蔽 `subagent`/`question`）+ `research_finish`、`research_delegate`（单条或 `tasks` 数组批量）、`research_publish`、`research_record`、`research_query` |
| **专家（`specialist`）** | 普通只读：`read`/`glob`/`grep`/`research_query`/`research_read_input`；盲评（`blind`）：仅 `research_read_input`（看不到项目目标、节点工作目录与材料来源） |

### 关键契约

- **冻结产物、知识绑定、`copy_to` 与 `export_to`**：`research_publish` 将工作区文件或内联内容按 SHA-256 固化到 `.research/objects/`（节点发布兼容 `workspaces/<nodeId>/` 路径前缀），支持顶层与逐条目绑定 `knowledge_refs`（自动固定为 `knowledge/K-xxx@rev`）；支持 `is_deliverable` 标记项目成稿，以及 `export_to` 原子拷贝并校验 SHA-256（账本已提交而导出失败时返回 `export_error` 与已冻结引用）。节点执行会话还可通过 `research_query(ref, copy_to)` 将冻结的 `pub/` 或 `spec/` 制品原子字节级复制到当前节点工作区（带 SHA-256 校验），避免跨工作区修订时手工抄写。
- **可验证主张（字段检查 + 依据/动因关系 + 撤回影响传播）**：`research_record` 在 `knowledge`/`revise` 上支持 RFC 6901 JSON 字段检查 `checks[]`（`eq`/`approx`/`lt`/`le`/`gt`/`ge`）；`relate` 区分依据（`grounded_in`/`depends_on`）与动因（`motivated_by`）并支持结构化审阅字段（`review_kind`/`result`/`limitations`）；`revise` 支持 `retract`/`correct`/`narrow`/`reword` 与跨历史版本反向 BFS 影响传播，自动把下游依赖的活跃知识标为 `challenged` 并返回受影响的发布引用。
- **DAG 血缘护栏与单一结项契约**：同代已有已结束节点后，`research_propose` 要求后续节点显式声明 `parent_id`（非阻塞派生/审阅/修订）、`depends_on`（硬前置汇聚）或 `root=true`（独立新支线）。`research_conclude` 要求必填 `summary`、`final_ref`（必须指向 `status="complete"` 的冻结发布并逐项通过完整性校验）、`outcome`（`answered` / `partial` / `unresolved`）、`gaps` 与 `review`；若仍存在活跃/未核实专家、当前代未结束或已暂停节点任务、未处置的 `challenged` 异议（含同 SHA 重发与 `result="challenges"` 审阅关系）、未通过（`inconsistent` / `not_checkable`）字段检查，或终稿绑定了已撤回/已变更主张，均禁止以 `answered` 结项；主协调直接新写且未经过后续独立复核的成稿或自引用/无效审阅引用禁止标为 `review.status="reviewed"`。
- **旧版账本保护**：若目录存在旧版 `.research/state.sqlite3` 且无新版 `ledger.sqlite3`，初始化、恢复、暂停/停止与看板均会报 `legacy_ledger_detected` 错误，避免静默新建并行数据库；若新旧库并存，状态栏与启动提示会明确提醒旧库已被忽略。
- **单轨 `tail` 上下文**：静态角色/身份/项目块保持跨状态与跨代不变，保留在 `system` 以稳定 KV 缓存；易变账本状态、运行态控制提示、`wind_down` 提示、条件 `budget_snapshot`（仅在配置有效执行上限时注入，未配置时彻底省略）和待决异议放入历史之后的临时 `<research_state>` 用户消息，并在最后一条持久历史内容上放置 `ephemeral` 缓存断点（不改写宿主消息数组）。
- **主协调边界与循环守卫**：主协调禁止写/改文件；同一执行内连续非推进只读/记录步数达 12 步在尾部注入软提醒、达 20 步选择性拦截、连续 4 次被拒触发干净中断并重置推进。
- **节点并发与专家安全兜底**：默认节点并发 `concurrency=2`、单节点专家并发 `specialistFanout=3`；`blind` 专家强制校验非空 `inputs[]`，单节点累计委派 `>= 3` 次专家时附带 `delegation_hint` 收口提醒；连续 `specialistStallMs`（默认 5 分钟）无流式推进（宿主 `retry` 状态刷新计时）或达到 `specialistTimeoutMs`（默认 60 分钟）绝对上限时中断并做一次 tool-free 补问，对 0 字节 `failed` 轮做一次退避重试，绝不将开场进度句归档为完整报告；无法确认退出时记录 `status="unverified"` 与 `exit_verified=false`。
- **后台原生 `shell` 等待与 4 维预算**：节点后台 `shell` 运行期间不累计空转，完成通知到达后自动续轮；预算支持 `turns` / `nodes` / `seconds` / `cost`，冷启动自动将此前运行中的项目安全置为 `paused`。

## 开发与测试

```bash
cd plugin
bun test
node_modules/.bin/tsc -p tsconfig.json --noEmit
```
