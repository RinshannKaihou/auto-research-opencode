# 版本记录

## v1.0.0-alpha.1（分支 `cursor/v1-slim-refactor` · 架构重构）

基于 `v0.2.11` 进行全量精简重构（生产代码较 `v0.2.11` 的 32,048 行缩减 **~73%**，不再依赖本地 Python 运行时）：

- **单进程 TypeScript / Bun + `bun:sqlite` 架构**：移除 Python 后端（`src/auto_research/`）、133 个 `method ==` 分支（含 `method in` 集合共 139 个）stdio JSONL RPC 及打包同步脚本；Server 插件直接通过 `bun:sqlite` `BEGIN IMMEDIATE` 同步事务（`WAL` + `synchronous=FULL` + `busy_timeout=30000`）管理 `<项目>/.research/ledger.sqlite3`（Schema v2，14 张表；自动幂等升级早期 alpha 的 Schema v1 库）与 `~/.local/share/auto-research-opencode/registry-v1.sqlite3`。
- **存储断代与旧库保护（Breaking）**：不再内置 `schema5`–`16` 与 DSH 0.6.11 原地自动升级；检测到旧版 `.research/state.sqlite3` 且无新版 `ledger.sqlite3` 时拒绝静默建新库并明确报错提示，二者并存时在状态栏与启动输出中显式警告。
- **10 个正交研究工具与保留的核心保障**（由旧版 27 个工具收口：22 个静态定义 + 5 个 `narrow()` 窄写工具）：
  - 保留主协调只读边界与 12/20/4 循环守卫、节点隔离工作区与后台 `shell` 等待、只读/盲评专家（盲评剥离 `ref`/`path`/`sha256`）与 5min stall / 60min cap 补问安全不变量、4 维预算（`turns`/`nodes`/`seconds`/`cost`，显式限额校验）与条件 `budget_snapshot`、单轨 `tail` 上下文（静态 `system` 不含易变状态以保持 KV 缓存）与 `ephemeral` 缓存断点、`export_to` 原子导出与 SHA-256 校验。
  - 保留可验证主张闭环：JSON 字段检查 `checks[]`（RFC 6901 + `eq`/`approx`/`lt`/`le`/`gt`/`ge`，`inconsistent` 与 `not_checkable` 均拦截 `answered` 结项，且禁止非撤回修订用空 `checks: []` 或单删失败项洗白）、发布物 `knowledge_refs` 绑定、依据（`grounded_in`/`depends_on`）与动因（`motivated_by`）区分及结构化审阅关系元数据、以及知识 `retract`/`correct`/`narrow` 跨历史版本反向 BFS 影响传播（禁止声明 `affected_scope_mode="none"`；非撤回修订均前滚有效依据边；解除 `challenged` 要求非空有效 `evidence_refs` 并保留 `impacted_by` 审计痕迹）。
  - TUI 看板精简为 3 视图只读看板（`1 概览 / 2 节点` 含 git-graph 多泳道 DAG 轨道与上下游链接 + `/ 3 产物` + 全屏 Markdown 阅读器，支持整份发布自动展开、多文件 `Tab` 切换与超 256 KB 报告 `n` 键续读）。
  - 运行态稳定性、血缘与收敛加固：修复主会话进入 `wait` 后收尾步遇限流/错误被覆写为 `error_limit` 导致无法唤醒的状态机缺陷；失败自动重试改用指数退避（`5s → 15s → 45s`，`ERROR_LIMIT=4`）并在暂停/停止/切代/退出时清理；补全 `parent_id` 全链路上下文/事件透传与同代后续波次血缘护栏（`parent_id` 非阻塞派生 / `depends_on` 硬前置 / `root=true` 三选一）；主协调与节点提示同步增加「防欠审计 + 防过审计 / 克制盲评频次与禁止机械字节切片 diff / 纯审阅节点直审不嵌套」双侧静态约束并在上下文暴露 `blocked_nodes`/`failed_nodes`/`total_specialists`/`total_in_node`；`research_conclude` 拦截主协调直接内联新写且未复核成稿或无效/自引用的 `review.status="reviewed"`；`blind` 专家强制校验非空 `inputs[]`，单节点累计委派 `>= 3` 次专家时在回执附带 `delegation_hint` 收口提醒，并将默认并发上调为 `concurrency=2`、`specialistFanout=3`；专家退出时清理 `sessions.active_exec`，并在宿主 `retry` 状态下刷新 stall 计时及对 0 字节 `failed` 轮做 1 次退避重试；新增节点专属 `research_query(ref, copy_to)` 字节级制品复制到当前节点工作区（原子写入 + SHA-256 校验，消除跨工作区修订的手工抄写开销），同时在 `research_publish` 中兼容节点自带 `workspaces/<nodeId>/` 路径前缀并在找不到文件/越界时给出 `copy_to` 指引。
- **语义变更与有意移除项（Breaking）**：
  - `research_propose`（含 `action="close"`）收归 `main` 专属；立项必填项简化为 `question`。
  - `research_finish.state` 改为 `done | blocked | failed`；`research_wait` 新增 `ask_user`/`options` 承接向用户提问；`research_conclude` 收口为单一必填契约（移除 `draft_id`）。
  - 移除 E3 多路线探索 4 工具子系统（`research_exploration`/`research_scope`/`research_route`/`research_decide`，保留 `route_tag` 与 `depends_on`）、evidence-v1 结论草案/自动附录（`research_prepare_conclusion`）、审阅义务与销项工具（`research_dispose`/`research_narrow_scope`/`research_review_scope`）、checkpoint 投递回执 CAS、`execution_refs`/`preserve_sources` 执行来源追踪、`research_snapshot`（`S-xxx#path`）、`research_consume`、`workspace-probe`、`maintenance_cli`、旧管理子命令（`takeover`/`detach`/`exploration`/`recover`），以及外部 TLA+/TLC 形式化脚本（改为 `make test` 内置 Bun 并发回归，仅覆盖指定交错场景，不等同于 TLC 全状态空间穷举）。
  - 宿主兼容声明沿用既有决议（M9）：以 OpenCode 2.2.5 为最低与已验证基线，早期 2.0.18 历史测试不代表当前协议兼容该版本，`@opencode/plugin` 与 `@opencode/theme` 仍固定 `2.2.5`；本分支另在隔离 `opencode v2.4.1`（Bun `1.4.4`）完成基础冒烟实测，不代表扩大正式兼容范围。

## v0.2.11 · 2026-12-04

本版覆盖 [#53](https://github.com/RinshannKaihou/auto-research-opencode/pull/53)，研究账本沿用 schema 16。

- **按生效执行上限条件注入 `budget_snapshot`。** 仅在配置了有效执行上限（`max_wall_seconds`、`max_tokens`、`max_cost`、`max_session_turns` 任一非空）、存在墙钟余量或进入非 `normal` 阶段时，才向 `main` 与 `node_core` 的上下文注入 `## budget_snapshot`。未配置执行上限（含关闭上限或仅配置 `max_total_nodes`）时彻底省略该块，避免模型将无上限的原始 `gen` 计数误判为隐式配额而提前收尾；主协调已指定的 `deliverable_ref` 改由仅对 `main` 可见的 volatile `## project_runtime` 承载（保持静态前缀缓存不变），RPC 与看板用量统计不受影响。存在生效执行上限时，即使处于 `normal` 阶段也同步附带当前非空 `limits` 与 `remaining_pct`（块配额由 400 放宽至 520），避免模型缺少分母误判余量。
- **再平衡主协调与节点角色指令。** 移除主协调提示中抑制新分支的提前收口措辞，恢复对缺失证据与独立验证补证节点的驱动（同时避免重复分支），并将收尾引导收紧为仅在 `budget_snapshot.phase` 为 `wind_down` 时生效；节点执行提示恢复正向独立审核委派语境（保留 `node_specialists` 去重检查与既有 `workspace directory` / `research_finish.summary` 契约）。

## v0.2.10 · 2026-12-03

本版覆盖 [#51](https://github.com/RinshannKaihou/auto-research-opencode/pull/51)，研究账本沿用 schema 16。

- **明确主协调无写权限边界。** 在自主模式主协调角色指令中写明主协调没有文件写／改工具（创建、合并或修改交付文件由节点执行会话完成），并写明 `export_to` 仅复制已冻结文件项，避免模型反复尝试直接写文件。
- **主协调执行内无进展循环兜底。** 插件按单次 execution 与 `messageID` 追踪主协调连续非推进步数（`read`／`glob`／`grep`／`research_checkpoint`／`research_note`，`research_query` 中性，推进类工具成功后按来源 execution 清零）：达 12 步在尾部注入提醒（保持系统前缀与工具定义不变）；达 20 步在 `execute.before` 选择性拦截非推进工具并继续放行推进工具；连续 4 步被拒触发干净中断（与人工 `/research stop` 隔离，失败自动重试，并发推进成功则取消过期中断），交由既有 `runtime_turn_finished`／`IDLE_LIMIT` 恢复或结项后安静退出。

## v0.2.9 · 2026-12-03

本版覆盖 [#47](https://github.com/RinshannKaihou/auto-research-opencode/pull/47)、[#48](https://github.com/RinshannKaihou/auto-research-opencode/pull/48) 和 [#49](https://github.com/RinshannKaihou/auto-research-opencode/pull/49)，研究账本沿用 schema 16。

- **交付冻结成稿。** 发布时可用 `is_deliverable=true` 指定当前研究代的项目成稿；`research_publish` 和 `research_conclude` 支持 `export_to`，由宿主写入目标并校验 SHA-256。若账本已提交、文件导出失败，回执会返回冻结引用、目标路径和失败原因。
- **复用专家意见。** 主协调和原委派会话可用 `research_query(ref="spec/<task_id>")` 分页取回报告。节点上下文提供近期专家记录及报告可读状态。默认结项契约会在终稿或其主张仍有直接反例时，拒绝 `answered` 与 `reviewed` 的组合；可处置异议，或在部分结论中记录剩余缺口。
- **减少重复调用。** 默认模式只展示当前可用的工具参数；`research_delegate` 支持单项或 `tasks` 数组。修改知识时使用带 `@rev` 的引用。宿主绑定 checkpoint 的已读版本，并处理发布的展示字段。
- **预算与收尾。** 节点和主协调可看到各自适用的预算余量。进入 `wind_down` 时提示优先整理已有结果，仍可对关键缺口定向补证。修复子节点故障后结项受阻、冷恢复时压缩用量的入账顺序，并稳定尾部收尾请求的缓存前缀。超时时记录已指定的成稿和未决异议。

## v0.2.8 · 2026-11-14

版本字符串自 v0.2.7 更新。下面只记 v0.2.7 之后合进 main 的改动：#45（feat: add autonomous exploration activation and proactive coordinator asking，合并提交 b494a59）。

**升级注意**
- **行为变化：** 新建项目的探索控制默认为 `auto`。本代开始时不激活 `exploration-v1`，读取策略保持 Legacy（`memory-v2`），结项保持 `legacy-v1`。目标明确时，主协调仍按单路径用 `research_propose` 和 `research_dispatch` 交付，不产生探索范围或候选路线。遇到有竞争路线的选择或发现问题，或单路径前提在大规模投入前被证伪时，主协调可调用只对主会话开放的 `research_exploration(action="enable")`，在同一事务里把本代切到 R1 上下文（`memory-r1-v1`）、`exploration-v1` 和 `evidence-v1`，并可同时创建首个范围（`@1`）。本代已经是 `exploration-v1` 之后，这个工具只保留 `ask`。
- **升级前的既有项目不会改成新的 `auto` 默认。** 配置里没有 `exploration_mode` 时：`exploration_policy` 为 `exploration-v1` 的按 `on` 保留；显式 `off` 和空配置 `{}` 按 `off` 保留，主协调不能自行开启探索或提问。要改用自主判断，在主会话执行 `/research exploration auto`。从更早 schema 迁入的副本按 `off` 建项，同样不套用新建项目的 `auto`。宿主单独设过 `context_policy=memory-r1-v1` 时，切到 `auto` 并开启新代仍保留这份 R1，仅当切换当时 `exploration_policy` 不是 `exploration-v1`，或 `context_policy_origin` 已有且不是 `exploration`。若切换当时已是 `exploration-v1` 而 `context_policy_origin` 还没有值，这次会补成 `exploration`（探索开启不会给已经设好的 R1 写 `context_policy_origin`），下一轮 `auto` 新代再回到 Legacy。探索开启时写入的 R1 同样会在 `auto` 的新代回到 Legacy。
- `/research exploration` 查看当前探索控制与策略。`on` 从本代起强制 `exploration-v1`、`evidence-v1` 和 R1，之后的新代继续保持。`off` 拒绝 `research_exploration` 的 `enable` 和 `ask`，停止新的探索编排，取消尚未启动的探索工作，已有结果、路线和风险保留。`auto` 交回主协调按代判断；当前代已经采用的结项契约继续生效。本代已有范围时，中途切回 `auto` 不拆掉这一代已经开启的探索。
- `research_exploration(action="ask")` 只在研究目标有关键分歧，或高成本路线、预算取舍需要人来决定时使用。项目正在运行时，它记录问题（`exploration.question_asked`），把主会话暂停原因设为「等待用户回复」（`awaiting_user`），并记下待答问题。用户在主会话直接回复普通消息（含仅附件），或执行 `/research auto [补充指令]`，会把回答记为用户指导并自动恢复续轮；斜杠命令里的补充指令进入恢复提示。账本没能记下补充指令时，恢复结果会写明失败原因。自动恢复的调用失败、且主会话仍在等待用户回复时，对话里出现一条不继续推进的提示，请改用 `/research auto` 手动恢复。项目级 `/research pause` 不会被这条自动恢复盖掉；暂停期间的普通消息仍然不恢复推进。尚未运行（manual）时，`ask` 只记录问题，不留下会粘住的暂停。主会话正在等待已派发的节点时，`enable` 和 `ask` 都会被拒绝，工具也不出现，提示是先等节点结果，而不是去执行 `/research auto`。节点执行会话不能调用这个工具。
- 探索控制为 `auto` 时，开启新代会把 `exploration_policy`、结项契约，以及由探索写入的 R1 上下文重置为未激活默认（`off`、`legacy-v1`、Legacy）。`on` 的新代继续 `exploration-v1`、`evidence-v1` 和 R1。`off` 之后的新代默认回到 `legacy-v1`。历史报告和已结束的结项不会重算。
- 没有 schema 变更，数据库仍是 schema 16。控制器归属、执行授权、checkpoint、待收尾和 tail 收尾语义保持原样。#45 没有部署，也没有改过真实研究会话、研究库或共享 OpenCode 后台。宿主兼容声明不变：`@opencode/plugin` 仍锁定 2.2.5，README 仍是至 2.2.5（含）。

当前用法以 README 和 [plugin/README.md](plugin/README.md) 为准；这两处已在 #45 改成上述行为。更早的版本记录和证据文档仍按当时的默认和命令记载。

## v0.2.7 · 2026-11-13

版本字符串自 v0.2.6 更新。下面只记 v0.2.6 之后合进 main 的改动：#43（feat: trim user-facing /research slash command surface，合并提交 e6799d3）。

**升级注意**
- **行为变化：** 用户能直接输入的 `/research` 斜杠命令收成：无参数 `/research`（打开只读看板），以及 `auto`、`pause`、`stop`、`budget`、`exploration`、`recover`、`help`。下列顶层子命令会报未知子命令，不再执行：`board`、`resume`、`init`、`status`、`context-policy`、`conclusion-contract`、`guidance`、`detach`、`retry`、`takeover`、`work`。
- **`/research resume` 已移除，改用 `/research auto`。** 项目处于暂停或冷启动，或项目仍显示运行但有受管会话因中断、无进展、出错或预算暂停而停下时，不带参数的 `/research auto` 继续当前这一代：不清运行预算，也不另开 generation。预算已经到限时，先用 `/research budget` 显式提额，再执行 `/research auto`；只输入 auto 清不掉预算暂停。普通聊天消息仍然不会恢复自动推进。已经结束的工作段不能靠 `/research auto` 重开，新的节点工作仍要显式排进新的工作段。
- 只建立项目、先调预算或开启探索：用 `/research auto --pause <研究目标>`。它不能用来暂停已经在跑的研究；暂停仍是 `/research pause`。
- 目录里已有停下的项目（手动、已停止或已结项），但还没有 OpenCode 主会话时，`/research auto` 会先要求确认单向接管，接管成功后再继续。只接管、不启动，用 `/research recover takeover`。节点重试用 `/research recover retry <任务 ID> <原因>`。顶层 `/research takeover` 和 `/research retry` 已移除。项目还在运行时不会从这里接管，需先在原宿主停下。
- 只读诊断改由无参数 `/research` 看板和侧栏呈现，包括控制器、未核实的报告或唤醒投递、未核实执行、是否已有宿主主会话、事件修复和会话位置警告。成员关系读取失败或超时时，不显示「没有主会话」，避免误提示接管。顶层 `/research status` 和 `/research board` 已移除。v0.2.6 升级注意里写的「显式 `/research resume`」「`/research status` 会附上位置说明」「`/research takeover`」改按本条的命令执行。会话位置仍不对时，还是把**同一个会话**移回注册根目录、等宿主位置真正变了、核对执行状态，再用 `/research auto`；位置仍不对时，恢复会在改控制状态或预留新轮次之前拒绝。
- 暂停时的运行提示、位置诊断（`research_session_location`）和工具入口缺失（`research_tool_entry_unavailable`）已改为指向 `/research auto`。
- `status`、`resume`、`detach`、`context-policy`、`conclusion-contract` 仍留在内部 RPC，供既有探针和测试调用，不再是用户斜杠命令。单独切换结项契约或读取策略不再占用顶层命令。
- 没有 schema 变更。控制器归属、执行授权、checkpoint、待收尾和 tail 收尾语义保持原样。#43 没有部署，也没有改过真实研究会话、研究库或共享 OpenCode 后台。宿主兼容声明不变：`@opencode/plugin` 仍锁定 2.2.5，README 仍是至 2.2.5（含）。

当前用法以 README 和 [plugin/README.md](plugin/README.md) 的命令表为准；这两处已在 #43 改成上述命令。更早的版本记录和证据文档仍按当时的命令记载。

## v0.2.6 · 2026-11-10

版本字符串自 v0.2.5 更新。下面只记 v0.2.5 之后合进 main 的改动：#40（fix: guard research sessions against workspace location drift，合并提交 65d4d90）。

**升级注意**
- **行为变化：** 已登记的研究会话固定在注册时的研究根目录。节点文件仍放在该任务自己的 workspace，用明确路径操作，不再把研究会话迁进 workspace。直接调用，以及经 `execute` 动态构造的 `tools.opencode.session_move`，在已核对的宿主钩子上都会被拒绝（工具名 `opencode_session_move`，代码 `research_session_move_unsupported`）。普通会话仍可使用这个原生工具。
- 会话已经离开注册根目录时，下一次入口给出漂移诊断，并停掉自动续轮，不会再排到 `no_progress` 才停。工作区或其他目录里的插件实例只拿到诊断，不能据此再挂一个控制器或接着跑这个节点。诊断写明研究根目录、当前会话目录和插件目录（`research_session_location`），这次请求不再带工具。`/research status` 会附上同一条说明。宿主在工具钩子之外把会话搬走仍然可能；这不是目录锁，之后的入口检查才会发现。别的插件在本钩子之后再改工具表，这次检查看不见。
- 已授权的工作上下文若缺少该角色需要的研究工具，或宿主工具目录不可用，会经原来的根控制器以 `fault` 暂停（`research_tool_entry_unavailable`），并在写入暂停之前先关掉这次请求的全部工具。暂停写失败时错误会传给宿主，不会假装已经暂停成功；这次请求仍然没有工具。已有的暂停（包括预算暂停）和非运行状态会保留。预算查询、预算修改和其他根上的管理操作不依赖某个无关的模型工具是否登记。核对插件加载和宿主工具目录之后，再显式 `/research resume`。
- `/research takeover` 必须在研究根目录执行。会话目录的规范路径不等于研究根时，会在改成员关系或调用接管之前拒绝，并提示先把会话移到根目录。被拒绝的会话仍是普通会话，原来的主会话不变。移到根目录后，同一个候选可以再接管。
- **已在子目录登记的旧会话不会自动迁回，也不会被自动接管。** 按[会话位置记录](docs/evidence/session-location/README.md)：由操作者把**同一个会话**移回它的注册根目录，等宿主上的位置真正变了，核对执行状态，再显式 `/research resume`。位置仍不对时，resume 会在改控制状态或预留新轮次之前拒绝。移动接口返回 HTTP 204 只表示可能已经入队。不要另建节点、不要改研究记录，也不要把本地 JSON 草稿当成已发布结果或已接受的收尾。无法重启的未核实执行仍走原来的人工核对，resume 不会为了这种节点要求先搬位置，也不会把它重新跑起来。
- 没有 schema、Python 后端、checkpoint、证据交付或 finish API 的变更。控制器归属、执行授权、checkpoint、待收尾和 tail 收尾语义保持原样。#40 没有部署，也没有改过真实研究会话、研究库或共享 OpenCode 后台。
- #40 的位置探针记录了 OpenCode 2.2.5 和 2.2.6 上各一轮 `direct`、`nested`、`drift`、`catalog`（本地脚本模型、隔离的 XDG 状态；2.2.5 用单独解出的二进制，经 `--opencode` 调用，没有替换全局宿主）。每条修好的用例都只发布一次、checkpoint 一次，并完成同一个任务。见[探针结果](docs/evidence/session-location/native-results.json)和[审阅处置](docs/evidence/session-location/review-response.md)。这不扩大兼容范围：`@opencode/plugin` 仍锁定 2.2.5，README 的宿主兼容声明仍是至 2.2.5（含）。其他宿主版本和真实研究模型没有在这项探针里测试。

## v0.2.5 · 2026-11-06

版本字符串自 v0.2.2 之后第一次更新。git 标签 v0.2.3 标在 #36 的合并提交上（含已经合进 main 的 #35），v0.2.4 标在 #37；打这两个标签时没有改版本字符串。下面列出 v0.2.2 之后合进 main 的改动。

**升级注意**
- **行为变化：** 省略 `contextPlacement` 时改为 `"tail"`（#38）。没写该选项的配置会从 `"system"` 变成 `"tail"`。想保留旧行为，显式写 `"contextPlacement": "system"`。未识别的值仍按 `"system"` 处理并写一次警告。Legacy 仍是默认读取策略，R1 仍需显式启用。这次改默认依据四组本地研究观察，不据此宣称成本或质量改善，也不表示先前评审要求的重复配对验证和全部提供方认证已经完成。见[默认变更记录](docs/evidence/context-cache/default-tail/README.md)。

- 新增插件选项 `contextPlacement`（#35）。`"tail"` 把随账本变化的科研上下文块和本次请求的证据投递警告放进历史之后的一条临时 `<research_state>` 消息，并在支持的历史内容上放置缓存断点，减少账本写入引起的前缀失效。保留现有上下文选择、12,000 字符预算、回执与执行控制；临时消息不写入会话历史。已完成一条真实 API 路由的配对试验，但两组工作量不同，tail 组出现重复等待且有一次请求用量未知，不据此宣称成本或质量改善。见[试验与限制](docs/evidence/context-cache/step3/README.md)。
- 收尾窗口的输入判定改为生成步骤关联（#36）：终结 marker 只保存生成它的 assistant message ID，收尾时读取原生 transcript，找出该消息之后到达的真实 `user` 输入。不保存会话级输入边界，不依赖请求串行或固定大小 ID 列表；模型生成期、`ensureContract`、工具入口前和服务接受期到达的真实输入都会得到无工具的 post-terminal 文本响应，已由后续步骤包含的输入不会再次要求回答。旧版本 warm marker 没有步骤信息时保留 0 工具屏障，但改用保守的文本响应。
- 只读兜底收窄到 tail 终结准备（#36）：system 模式和没有终结动作的普通 tail 请求在事件边界变化时保留原工具与 placement；节点未授权、盲评、事件故障等原有防线不变。
- 修复 tail 收尾的两处缺陷，并部分缓解第三处（#35、#36）。已接受的 `research_wait` / `research_finish` 在临时无法确认授权时不再丢弃标记，改用完整系统的只读请求，恢复后继续原来的收尾；收尾指令、工具集和上下文位置改为在所有异步准备完成后的同步尾段提交，准备前后无条件核对 marker（包括从无到有），准备期间出现新执行、新事件或标记变化时不再沿用旧判断。收尾期间用户发来的普通消息（含纯附件）改用宿主原生 `queue` 延后投递，保留原消息 ID、文本、附件和次序，并在携带它的那一步替换旧收尾指令。该交接仍被宿主契约阻塞：OpenCode 2.2.5 在当前执行的下一个步骤投递 queue，节点 finish 之后没有后续执行，消息不能保证进入正常轮次；插件没有自建队列、不取消执行、不重发用户消息。验收门与阻塞记录见 [handoff](docs/evidence/context-cache/handoff/README.md)。
- 研究目标里的换行或其他控制字符不再原样进入会话标题（#37）。OpenCode 2.2.5 会把含换行的标题交给 OpenTUI，触发 `ot_session_control failed: InvalidArgument` 并让 TUI 崩溃；该标题已经写入会话，再次打开仍会崩溃。创建主会话、节点会话和专家会话前，把控制字符收成空白、连续空白收成一行，显示标题截到 80 个 Unicode 码位；收完为空时用 `Research`。研究目标原文和发给后端的参数不变。

## v0.2.2 · 2026-11-04

- 专家不再用固定的 10 分钟墙钟打断仍在推进的会话。默认连续 5 分钟没有新的推进（流式推理、文字、工具调用或工具输出）才停下，另有 60 分钟绝对上限。两种停下都会在同一子会话里补问一次（等待 60 秒，不关闭推理）；没有可用报告时分别记为「专家一段时间没有新的推进，没有可用报告」和「达到专家时间上限，没有可用报告」。`specialistTimeoutMs` 改为绝对上限（默认 3600000），新增 `specialistStallMs`（默认 300000）。宿主没有 `session.busy`（OpenCode 2.2.5 即如此）时，用已观察到的执行开始和结束事件判断子会话是否仍在忙。
- 专家任务单写明停滞时限和绝对上限，并要求边做边把发现写进回复。
- 委派被取消时，不再把开场进度句归档成报告。以失败结束且没有触发时限的轮次，把已有文字标明未完成、未核实后归档，状态仍不是完成，开场进度句不会成为完整报告。成功结束但文字出现在后续工具调用之前时，按顺序归档启动消息之后的全部助手文字，并标明「可能只是进度说明」。
- 超时补问被拒绝时，记录同时保留停滞或绝对上限的原句和拒绝原因（事件流需核对、研究已暂停或停止、或自主调度预算到限）。事件流需核对的控制器错误带有 `research_events_need_check`，补问拒绝按该代码识别。
- 增加专家子会话生命周期的 TLA+ 检查。`make verify-specialist-lifecycle` 先比对覆盖函数指纹，再跑 TLC；`make test` 不跑这项检查。
- 收录一份真实 OpenCode 2.2.5 上 `ctx.session.context` 的文字、工具、文字一轮样本，见 [session-context](docs/evidence/session-context/README.md)。
- 移除 Codex app-server 可行性探针（`hosts/codex/spike/`）；Codex 宿主适配已暂停。
- `AGENTS.md` 写明 Ari 在本地用 opencode 开发时使用 `ari/` 分支前缀（只记在文档里），并写明 `main` 目前没有分支保护，CI 失败不阻止合并。

## v0.2.1 · 2026-11-03

- 探索模式加入持续策略和按状态组织的动态上下文；优先保留控制、角色、短策略与未尝试计数，限制样本标题长度。
- 新增只读 exploration_inbox，按工作及 attempt 聚合结果并分页；历史尝试状态与当前任务状态分列。
- 对严格白名单内的机械完成确认及纯 scope 状态动作减少重复待办，保留审计记录、执行控制和完整依据检查。
- 修正结项提示、关闭探索时的 work_batch schema、工作种类绑定与内置 Python 模块打包；补充相关回归及独立包实际查询。
- 修复同一文件时间戳内重写材料的内容校验，以及并发写入 memory projection 时共用临时路径的竞态。
- 增加 GitHub CI 与 Codex app-server 可行性探针及安全说明；Codex 仍为实验性调研，尚非正式宿主支持。
- 数据库仍为 schema 16。探索改进已通过回归与独立包脚本验证，真实模型探索质量及成本收益尚未验证。

## v0.2.0 · 2026-11-02

**SDK**

- `@opencode/plugin` 与 `@opencode/theme` 固定为 2.2.5，只锁定可复现安装和类型检查，不代表宿主只支持这一版。宿主兼容至 2.2.5（含）：已在 2.2.5 验证，更早在 2.0.18 验证过，中间版本未逐个复验；2.2.5 之后尚未测试。插件不绑死某一个版本，运行时不检查宿主版本。拉取后在 `plugin/` 执行 `bun install`。
- 2.0.18 带入的 zod 4.1.8 落在 GHSA-mrhx-c7xc-m3w5（高，CVSS 3.1 7.5；4.6.6 之前的版本，固定于 4.6.6）范围内。2.2.5 的锁文件不再包含 zod。
- `@opencode/plugin` 2.2.5 的 peer 要求 `@opentui/core` 与 `@opentui/solid` >=0.8.0，本仓库 devDependency 仍为 0.5.12；`@opencode/theme` 另嵌一套 `@opentui/core` 0.8.0。宿主编译 JSX 时换用自己的 OpenTUI，运行不受这份重复影响；`bun install` 可能提示 peer 不一致。

**后台执行与暂停恢复**

- PR #13 第三轮 review：真实后端验证 transcript 投递见证，保留原生 start 序号并检查精确消息授权，修复缺失／迟到投递事件时的新轮绑定；同轮检查避免重复读取完整 context。resume 先分类再修改，投递过期从空闲等待开始计时，补充事件缺口修复分工。

- PR #13 第二轮 review：补查避让正常事件并二次确认遗漏，状态重读及条件更新防止误暂停；慢 transcript 读取不占项目队列，并逐步退避。投递丢失可核对或明确暂停，热重载不重建 inbox／重复预约。失败事件写库出错不再堵住终态队列；未绑定的在途执行只阻止恢复，不误记退出未知。

- 原生后台 shell 等待不再误触发空转暂停；完成通知按执行轮次授权和去重，覆盖通知早于 after hook、入队与投递跨轮的竞态。
- 暂停中的在途轮保留 shell 收尾权限；前台失败及中断通过宿主终态事件结清，缺失终态时原子建立任务核实入口。恢复清零持久空转计数并报告受阻任务。
- 同进程热重载保留后台运行；每 15 秒补查遗漏终态，冷启动及无法核对的唤醒保留人工核实。启动后台任务本身仍接受无进展检查。
- 前台终态删除临时意图；为原生 shell 查询增加可重复安装的辅助索引，既有 schema 16 数据格式不变。测试、宿主探针与 Review 处置见 [后台执行验证记录](docs/evidence/background-shell/README.md)。

**E3**

- PR #12 review 修复：接管后的当前 main 可核实历史终态资源；空资源不持租约，资源等待有持久去重通知。修正真实缺失／未处置结果与在途工作计数。
- 显式分页大包上限收紧至 256KiB，决策页默认 16KiB，仅第一页附完整 manifest；当前请求完整交付要求不变。批量物化部分失败返回已记录的决定和逐项错误，避免重复决策。
- 同 scope 单项在途限制已移除；共同 work 与 nodes 上限仍需用户显式配置，concurrency 只约束运行数。已暂缓／关闭范围的声明依据变化仍保留待处理结果用于结项；该变化投影本身不发通知或唤醒。

- 后续契约核验：未启动工作会复核实际输入及其支撑；所有 schema15 及更早版本的未启动探索意图需重新批准（`exploration_basis_format_upgraded`）；`scope-work-v1` 仅为 E3 开发期格式。异步缺失结果会跨选择保留并在暂缓／停止时记录理由；明确标记未知的比较条件不会因双方相同而变为可比。
- 多个本代 scope、固定路线关系及组件、批量投入、预期／缺失结果、临时选择与追加修订；共享探针使用一个节点和一份预留。局部执行依据与项目最终依据分别核验。
- schema16 扩展既有 runtime 预留账本：共同计划 work units、命名资源原子认领与排队；实际 token／费用及未知用量分列。未知退出不释放资源，用户核实后才可释放。
- 不同基线、负载、指标、单位或环境保持不可比；组合重新实验，退化后从固定输入恢复，暂缓路线恢复需要新条件与证据。
- 最终证据汇入本代所有范围、最新选择及缩小历史；大包显式采用固定完整分页，默认32KB契约保留，当前结项请求仍须完整交付。
- 主上下文、可穷尽索引和三入口看板展示多范围、预算和等待；实际验证与模型效果边界见 [E3 工程记录](docs/evidence/e3-multiroute/README.md)。尚未发布或切换共享宿主。

**E1／E2**

- 新增显式启用的单范围、多候选、顺序探针循环：候选、选择、待处理结果和派发意图持久保存，继续沿用现有节点与预算；陈旧依据不会启动新工作，重启恢复不重复派发。
- 新增一致分页的证据视图和 `evidence-v1` 结项契约；按核心主张、相关风险、类型化审阅和停止理由形成草案，完整交付后绑定最终报告及同源证据附录。历史审阅和自述不自动升级为覆盖。
- PR #11 复审修复：旧快照过期不影响同批有效回执；持久草案可在缓存淘汰和后端重启后重读。材料按固定身份跨请求分页，当前结项请求读取有大小上限的决策包；已读范围不代表模型理解。
- 二轮复审：材料页失效不再阻断协调者后续工作，逐页保留原因并允许恢复后重读；决策包保留显式风险分组并去除重复的材料身份，逐项审计与旧草案继续可用。
- 探索探针失效、关闭或不能物化时保存结果并通过可靠通知唤醒等待中的协调者；关闭后可处理结果。执行复检仍在启动事务中，Legacy 节点不增加 E2 观测等待。
- 结项契约按 generation 保存：本代只升不降，探索关闭后的新代默认 Legacy；schema 15 逐级备份迁移，历史记录不重算。目录子文件与独立文件的相同内容也会识别为自引。看板继续使用三个主入口，路线位于研究视图中。
- R2 主会话读入的精确引用会加入当前审阅范围；`accept_previous` 只复用精确 target/change 的历史审阅，不自动处理其他挑战。首次依据核对仍按当前状态建立义务。
- 修复事件健康状态正常时返回未定义字段导致实际 OpenCode 状态 RPC 拒绝响应；冷重启后的未知执行仍需核对。
- 本地工程测试和隔离宿主剧本不等于真实模型效果；配对质量／成本评估尚未开展，新能力保持 opt-in。

**运行控制与派发**

- 最低 OpenCode 宿主提升至 2.2.5（SDK 仍为 2.0.18）；写入使用当前 controller owner，显式恢复同时核对会话暂停原因，stop／预算截止后的未知执行需人工核对。
- 二轮复审：续轮在宿主调用前失败只暂停、不误标任务；撤销未发送轮次的授权与预留。盲评在交接和归属故障路径同样替换系统提示。事件故障在状态与侧栏显示，未确认归属的事件有界暂存；连续三次未发送的派发暂停调度，避免反复刷启动记录。

- 区分同进程插件重绑定、真正冷启动与控制器身份不明；持久化控制版本和所有者，未知执行保留待核实。
- 任务启动、当前轮结束、报告交付和专家启动记录稳定身份与阶段；暂停拒绝新授权，已授权节点轮可收尾，丢失回执不自动重派。
- 主协调的原生执行工具在请求过滤和执行前两处受限；新增带用户确认的控制器、任务、专家、通知核对与节点重试命令。
- schema 12 逐级备份迁移，历史成功请求保留原响应；隔离宿主、打包与历史项目副本的验证和剩余发布门见 [运行控制验证记录](docs/evidence/runtime-control/README.md)。

**R2**

- 二轮复审收尾：源码探测移到宿主 worker，缓存未变文件并限制时间／目录项／文件数／读取字节，环境目录和不可变 inputs 排除；后端不扫描，重放不读文件，跨工作段或超限保持 unknown。
- 观测归属可缺失，不再阻断项目库已提交而登记库尚未更新的 detach 重试；失败的 deadline 刷新保留旧计时器。
- Legacy／R1 的 checkpoint 整块上限为 4,000 字符，超限走显式读取，保护科研依据预算；Legacy 的挑战摘要按当前 generation、最新事件优先。

- 修复审阅 challenge 随 scope、节点结束或 generation 消失：完整／部分挑战独立保留，使用精确 review_event 和证据登记处置；主协调可直接声明 review scope。
- 历史对象缺失不再阻断 checkpoint／控制操作，缺口在风险中展示；新引用仍严格校验。移除重复及无关工作流 reconcile。
- 启动契约失败可重新检查；相同快照复用回执、query 回执稳定去重，完整 checkpoint 优先交付，回执等待不突破上下文期限。控制事件不等待遥测持久化，观测关联并入业务响应，非写请求不再误报 replayed。
- deadline 改为按运行状态／改额事件定时；节点真实源码／配置变化可计入开发推进，cost 支持小数。会话退出清理交付缓存，压缩历史不保留完整旧工具输出，统一插件实例 ID，修复 cursor 校验及迁移连接关闭。
- 兼容说明：模型端 typed relate 的 depends_on／branches_from／revises 要求后继节点 source，知识支撑关系要求显式 revision 并追加版本；旧无 contract 的 relate API 保留原路由。直接／离线 checkpoint 首次调用须提供 expected_revision，历史成功请求仍原样重放。Legacy／R1 均执行 CAS。

- schema 11 增量迁移，保留旧 requests、结项和 todo；只读支持 9／10／11，升级前一致性备份及失败重试可恢复。
- 模型使用 record／revise／checkpoint／dispose／narrow_scope 五个窄工具；旧 memory action 保留适配。修订 preset、显式来源保留和落盘检查响应减少重复填写，不推定执行来源。
- checkpoint 绑定实际交付给模型的完整快照和真实工作身份，首次写入强制 CAS；同轮并行写、旧缓存、跨进程与迟到响应不能更新基线，原成功请求仍可重放。
- 发布／修订／结束形成候选；节点实际依赖和主协调显式采用形成精确审阅义务。完整报告仅关闭对应任务，挑战与未处置风险保留；支持出入范围、重开和显式例外。
- typed relate 路由知识支撑、节点依赖与审阅；知识关系追加版本，引用派生采用，同用途 consume 去重，motivation 不进入支撑传播。
- 持久轮次、总节点、wall-clock 限制与领域事件进展判断覆盖自主调度。重启／resume 不清账，到时停止继续调度并请求中断；外部退出未核实保持未核实。
- 独立调用元数据记录拒绝、真实 IPC 重试／重放、原生模型／variant／usage 和外部工具执行；缺失用量保持未知，聚合事件不重复收费。
- 现有依据检查显示义务与折叠候选，运行详情显示预算及覆盖。三主入口与 Legacy／R1 读取策略保留。验证与统一验收见 `docs/evidence/r2-runtime/README.md`；尚未发布或进行真实模型效果实验。

**R1**

- 修复筛选集合续页、未知决策引用、活跃 attempt 遗漏、小预算展开范围和异步详情覆盖；过时分页明确要求刷新。
- 旧字段失败按引用关系进入当前风险，完成通知与普通发现索引统一口径；相同策略不写配置事件，分段引用摘要采用确定排序。

- 新增可显式启用的 `memory-r1-v1` 读取策略，展示 critical/findings 与折叠的审阅、文书索引，保留 legacy 默认。
- 查询支持风险、发现及完成节点索引分页；字段检查仅读取持久化结果；固定引用和条件截断带展开入口。
- 看板增加可读的风险与审阅视图、类型／节点／状态筛选、列表翻页、固定版本完整详情和依据导航；原始 JSON 改为按需查看。文件、目录支持续读和翻页，过程图的知识计数覆盖全部页面。
- 看板主导航收敛为概览／研究／成果；运行会话归入研究，发布材料与依据检查归入成果，`v` 切换所属内容。检查页移除重复的发现和完成节点列表，保留 query 查询。
- 上下文检查仅保留开发读取与回放接口；看板没有独立诊断入口或专用快捷键。context-policy 命令区分当前策略与最近一次保存的注入策略。
- 主会话可用 context-policy 命令切换；后续请求生效，清除已有及进行中的旧策略缓存。
- 同一 SQLite 事务构建 shadow，保存选择、覆盖与字符统计；同步脚本及独立 tarball 测试包含新模块。
- schema 仍为 10；R1 开发和内部验证完成，等尚未发布。默认策略保持 legacy，M4 真实模型效果对照后另行决定默认切换。

**升级注意**
- 已发布的 schema 10 升到 16 是单向的：首次可写打开（含研究会话的状态查询或恢复）会逐级备份并升级，升级前请先备份数据库。不支持 schema 16 的旧插件不能写入升级后的库；独立只读浏览不迁移。
- 直接或离线的首次 `research_checkpoint` 必须提供 `expected_revision`；历史成功请求仍原样重放。
- typed `relate` 的 `depends_on`／`branches_from`／`revises` 要求 source 为后继节点；知识支撑关系要求显式 revision，并追加版本。无 contract 的旧 relate API 仍走原路由。
- schema 15 及更早保存、尚未启动的探索工作，升级后须重新批准，原因为 `exploration_basis_format_upgraded`。

**已知限制**
- v0.2.0 发布时有两项 Python 测试已知失败：`tests/test_067_regressions.py::test_ce24_declaration_table[12]`（Python 3.12）、`tests/test_artifacts.py::ArtifactTests::test_source_changed_during_copy_is_not_published`。v0.2.6 准备时在 Python 3.12.3 上 `make test` 已通过（886 项，含这两项），不再把它们列为当前已知失败。
- `@opentui/core` 与 `@opentui/solid` 固定为 0.5.12，而 `@opencode/plugin` 2.2.5 声明的 peer 要求 >=0.8.0。
- 没有 CI。
- 尚未用真实模型完整跑过并核对效果。

## v0.1.1 · 2026-09-29

实验版本，针对真实研究实例暴露的问题修复状态归属与交付要求。

- checkpoint 在后端绑定真实工作归属，拒绝跨节点和伪造来源；恢复时隔离历史误归属/未知来源记录，保留原始研究记录和版本序列。
- 结项时验证最终报告引用的完整性及所引用材料的固定版本，要求已交付完成的报告和显式的结果、未解决项、审阅声明。
- schema 10 保存只追加、不覆盖的结项记录；引用校验、主会话本次执行结束和运行状态更新原子提交，支持幂等重试。
- 状态、概览、恢复和导出保留结项记录；区分登记的最终报告与最新阶段成果。旧 schema 9 支持只读浏览及备份后升级，历史结项不推定审阅通过。
- 打包清单补齐 `schema10.py` 和 `conclusion_store.py`；`prepack` 自动同步后端，新增独立 tarball 启动、结项及重启读取测试。

**升级注意**
- `research_conclude` 新增必填 `outcome`、`gaps`、`review`，旧调用不再兼容；最终发布的材料必须交付完成。
- 首次以可写存储打开项目（包括研究会话状态查询/恢复）即可能迁移到 schema 10；迁移前保存 schema-9 备份，独立只读浏览不迁移。
- 旧版不能直接写入 schema 10。仅回退代码不够；恢复升级前研究记录备份会丢失升级后的记录。

**仍未解决**：逐条检查研究结论的适用条件和证据依赖、反例处置与最终审阅、统一实验预算执行、复现包完整性、模型成本采集及框架效果对照。v0.1.1 不应被解读为科学结论自动通过验收。

## v0.1.0 · 2026-09-28

第一个版本。研究记录来自 DSH 版插件 0.6.11（[auto-research-dsh](https://github.com/RinshannKaihou/auto-research-dsh)），数据格式为 schema 9。

**自主推进**
- `/research auto <目标>` 一条命令建立项目、新建主会话并开始，在首页也能用。
- 推进引擎由 OpenCode 每轮结束的事件驱动：主协调规划并派发节点，每个节点有自己的执行会话和工作目录；节点结束后，插件把结果交回主协调并唤醒它。
- 保护措施：
  - 连续 3 轮没有写入研究记录就暂停；
  - 一轮出错自动重试一次，再出错就暂停；
  - 用户中断会暂停这个会话；
  - OpenCode 重启后项目先暂停，用 `/research resume` 继续。
- 在研究会话里打字会记为"用户指导"，不会打断推进。
- 所有自动推进的轮次都使用开始研究时在界面里选中的模型。

**节点内专家**
- `research_delegate` 叫一位只读专家，`research_delegate_batch` 一次叫一批同时运行；每个节点同时最多 2 位，每位最多 10 分钟。
- 只读有两道保证：会话级权限规则，以及每次请求的工具过滤。研究记录也拒绝专家的写入。
- 盲评模式：专家只看得到编号为 `input-N` 的已发布文件，OpenCode 的系统提示词整段替换掉。
- 完整报告存进研究记录；OpenCode 重启后，还没交回报告的专家会被停下并记为"未完成"。

**界面**
- `/research board` 全屏只读看板，分五个视图：概览、研究过程、成果与知识、材料、运行。
- 研究会话里有右侧栏研究面板和输入框上方的状态条。

**其他**
- `/research takeover` 单向接管 DSH 建的项目。
- 研究会话里不提供 OpenCode 自带的 `subagent` 和 `question` 工具；普通会话的请求和装插件之前完全一样。

**已知限制**
- 还没有用真实模型完整跑过，只用按剧本应答的模拟模型在真实 OpenCode 里跑通过。
- 同时运行多个节点（`concurrency` 大于 1）还没有充分测试。
- 还没有做：主协调的项目级整理专家、独立讨论会话、从快照接手。
- 专家会话不会挂在节点会话下面，而是会话列表里的独立会话。
