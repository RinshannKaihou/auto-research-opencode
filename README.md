# Auto Research · OpenCode V2 自主研究插件

**当前版本：v0.3.0**（2026-12-10，实验版本）。基于 `v0.2.11` 进行架构重构，由原 TS + Python 双进程重构为**全 TypeScript / Bun + `bun:sqlite` 单进程**架构（生产代码 9,369 行，较 `v0.2.11` 的 32,048 行缩减 **~71%**）。版本变化见 [CHANGELOG.md](CHANGELOG.md)。

给出一个研究目标，插件在 OpenCode V2 里驱动模型自动完成规划、派发、实验、独立专家复核、综合和结项，中间无需反复催促。你可以随时插话指导、暂停或停止；所有节点、冻结材料、知识修订和结论均保存在项目目录 `.research/ledger.sqlite3` 中。

## 架构与目录

| 路径 | 内容 |
|---|---|
| `plugin/index.ts` | Server 侧薄入口：注册 10 个研究工具、钩子、事件流与 RPC |
| `plugin/tui.tsx` | TUI 侧入口：`/research` 命令、状态侧栏/状态条、3 视图看板 |
| `plugin/rpc.ts` | TUI 与 Server 之间唯一的 3 方法窄 RPC 通道 |
| `plugin/src/core/` | 单进程核心层：`bun:sqlite` 14 表账本（Schema v2）、SHA-256 不可变产物与 `export_to`、JSON 字段检查（`checks[]`）、知识撤回/影响传播、4 维预算、只读查询投影、会话登记表与旧库检测 |
| `plugin/src/runtime/` | 运行时引擎：事件驱动自主循环、单轨 `tail` 上下文、10 个正交工具、角色与循环守卫、只读/盲评专家（含停滞/超时补问与退出核实不变量） |
| `plugin/src/ui/` | 终端 UI：会话侧栏、弹窗与 3 视图只读看板（`1 概览 / 2 节点 / 3 产物` + Markdown 全屏阅读器） |
| `plugin/test/` | 按领域组织的单一 Bun 测试套件（核心层、运行时、引擎/专家并发不变量、端到端与看板） |
| `docs/` | 界面截图与历史里程碑验证/评审决议索引（见 [docs/README.md](docs/README.md)） |

## 环境要求

- **OpenCode V2**：宿主兼容声明沿用既有决议（以 OpenCode 2.2.5 为最低与已验证基线，不扩大正式兼容范围；早期 2.0.18 历史测试不代表当前协议已验证该版本；插件不绑死单一宿主版本，运行时不检查版本）。本版本另在隔离 `opencode v2.4.1`（内置 `Bun 1.4.4`）下完成基础冒烟实测，仅验证插件加载/RPC/账本读写，不代表全量宿主兼容性验证。`@opencode/plugin` 与 `@opencode/theme` 仍固定为 `2.2.5`。
- **Bun**：仅需 Bun 安装依赖与运行测试；**不再需要本地 Python 3.11+ 运行时**（仅可选的隔离宿主冒烟脚本用到标准库 `python3`）。

## 安装与使用

1. 安装插件依赖：

   ```bash
   cd plugin && bun install
   ```

2. 在 `~/.config/opencode/opencode.jsonc` 中添加插件目录的绝对路径：

   ```jsonc
   "plugins": ["/Users/<你>/work/agent-research/auto-research-opencode/plugin"]
   ```

   可选参数：

   ```jsonc
   "plugins": [
     {
       "package": "/Users/<你>/work/agent-research/auto-research-opencode/plugin",
       "options": {
         "concurrency": 2,
         "specialistFanout": 3,
         "specialistStallMs": 300000,
         "specialistTimeoutMs": 3600000
       }
     }
   ]
   ```

3. 重启 OpenCode 后台服务：

   ```bash
   opencode service restart
   ```

4. 在项目根目录启动 OpenCode（无人值守建议加 `--auto`），输入：

   ```text
   /research auto <研究目标>
   ```

### 常用命令

| 命令 | 作用 |
|---|---|
| `/research` | 打开 3 视图只读看板：`1 概览` · `2 节点`（git-graph 多泳道 DAG + 专家子项，Enter 跳会话）· `3 产物`（Tab 切材料/知识，Enter 全屏 Markdown 阅读） |
| `/research auto <目标>` | 建立并启动自主研究 |
| `/research auto --pause <目标>` | 仅建项暂不启动（适合先配预算） |
| `/research auto [补充指令]` | 恢复暂停的研究，或开启新代重开已停止/结项项目 |
| `/research pause` | 软暂停：停止新轮次与新派发，当前轮自然收尾 |
| `/research stop` | 停止研究、取消排队任务并请求中断活跃会话（需确认） |
| `/research budget` | 查看持久预算；`/research budget <turns\|nodes\|seconds\|cost> <正数\|off> <原因>` 调整限额 |
| `/research retry <节点或任务ID> <原因>` | 为已结束或暂停的节点重新排队执行（需确认） |
| `/research help` | 显示帮助 |

详细机制与 10 个模型工具说明见 [plugin/README.md](plugin/README.md)。

## 数据代际与 v1 能力边界

- **存储断代（v1/v2 断代）**：
  - 新项目数据存放在 `<项目>/.research/ledger.sqlite3`（Schema v2，14 张表，WAL 模式；早期开发期的 Schema v1 库打开时自动幂等升级至 v2）与 `<项目>/.research/objects/`（SHA-256 不可变对象存储），节点工作目录位于 `<项目>/workspaces/X-xxx/`。
  - 全局会话登记表为 `~/.local/share/auto-research-opencode/registry-v1.sqlite3`。
  - 本架构不再内置旧 `schema5`–`16` 与 DSH 0.6.11 原地自动升级逻辑；若目录存在旧版 `.research/state.sqlite3` 且无 `ledger.sqlite3`，插件会拒绝静默新建并明确提示切换目录或离线迁移；若二者并存，会在状态栏和启动提示中显式提醒旧库已被忽略。
- **保留的可验证主张核心**：
  - `research_publish` 支持顶层与逐条目绑定 `knowledge_refs`（固定到精确 `@rev`）；
  - `research_record(action="knowledge"|"revise")` 支持 RFC 6901 JSON 字段检查 `checks[]`（`eq`/`approx`/`lt`/`le`/`gt`/`ge`），写入时自动核验，存在 `inconsistent` 或 `not_checkable` 检查时禁止 `answered` 结项；
  - `research_record(action="relate")` 区分依据（`grounded_in` / `depends_on`）与动因（`motivated_by`），支持结构化审阅元数据（`review_kind` / `result` / `limitations`）；
  - `research_record(action="revise")` 支持 `change_kind`（`retract`/`correct`/`narrow`/`reword`）与版本精确影响传播（`retract`/`correct`/`narrow` 均禁止声明 `affected_scope_mode="none"`；仅沿 `grounded_in`/`depends_on`/`evidence_refs` 自动将下游活跃主张标为 `challenged`，不沿 `motivated_by` 误传；非撤回修订均前滚有效依据边，存在未通过检查时禁止用空 `checks: []` 或单删失败检查洗白，解除 `challenged` 需提供非空有效 `evidence_refs` 并保留 `impacted_by` 审计轨迹）；绑定已撤回/变更主张的终稿禁止 `answered` 结项。
- **有意移除的 v0.2.x 复杂子系统**：
  - 移除独立 Python 后端（`src/auto_research/`）、133 个 `method ==` 分支（含 `method in` 集合共 139 个）stdio JSONL RPC 及打包同步脚本；旧 27 个模型工具（22 个静态定义 + 5 个 `narrow()` 窄写工具）收口为 10 个正交工具；
  - 移除 E3 多路线探索 4 工具子系统（`research_exploration`/`research_scope`/`research_route`/`research_decide`，保留轻量 `route_tag` 与 `depends_on`）、evidence-v1 结论草案/自动附录（`research_prepare_conclusion`/`draft_id`，改为单一必填 `research_conclude` 契约）；
  - 移除独立审阅义务与销项流（`research_dispose`/`research_narrow_scope`/`research_review_scope`）、checkpoint 投递回执 CAS、`execution_refs`/`preserve_sources` 执行来源追踪、`research_snapshot`、`research_consume`、`workspace-probe`、`maintenance_cli` 及旧斜杠管理子命令（`takeover`/`detach`/`exploration`/`recover`）；
  - 移除外部 TLA+/TLC 形式化验证脚本（`spec/`、`scripts/verify_specialist_lifecycle.py`），改为 `make test` 内置的 Bun 并发回归测试（仅覆盖指定交错场景，不等同于 TLC 全状态空间穷举）；
  - 看板从 6 子视图精简为 3 只读视图（`1 概览 / 2 节点 / 3 产物` + 全屏 Markdown 阅读器，支持整包展开、多文件切换与超长报告分页续读）；
  - `research_propose` 收归 `main` 专属（节点通过 `open_question` 与 `research_finish` 回报由主协调统一规划），`research_finish.state` 采用 `done | blocked | failed` 三态。完整变更清单见 [CHANGELOG.md](CHANGELOG.md)，`docs/evidence/` 下 `e1-*`/`e3-*` 等目录保留为 v0.2.x 历史里程碑记录。

## 开发与验证

```bash
make test                         # Bun 单元测试 + tsc 类型检查 + 生产代码行数门禁（≤ 9,614 行）
```

## 许可证

本项目采用 [Apache License 2.0](LICENSE) 授权。
