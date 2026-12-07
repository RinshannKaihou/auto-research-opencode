# Auto Research · OpenCode V2 自主研究插件（v1 精简架构）

> **当前分支**：`cursor/v1-slim-refactor`（基于 `v0.2.11` 架构重构，生产代码较 `v0.2.11` 缩减 **>75%**，由原 TS + Python 双进程重构为**全 TypeScript / Bun + `bun:sqlite` 单进程**架构）。

给出一个研究目标，插件在 OpenCode V2 里驱动模型自动完成规划、派发、实验、独立专家复核、综合和结项，中间无需反复催促。你可以随时插话指导、暂停或停止；所有节点、冻结材料、知识修订和结论均保存在项目目录 `.research/ledger.sqlite3` 中。

## 架构与目录

| 路径 | 内容 |
|---|---|
| `plugin/index.ts` | Server 侧薄入口：注册 10 个研究工具、钩子、事件流与 RPC |
| `plugin/tui.tsx` | TUI 侧入口：`/research` 命令、状态侧栏/状态条、3 视图看板 |
| `plugin/rpc.ts` | TUI 与 Server 之间唯一的 3 方法窄 RPC 通道 |
| `plugin/src/core/` | 单进程核心层：`bun:sqlite` 11 表账本、SHA-256 不可变产物与 `export_to`、4 维预算、只读查询投影、会话登记表 |
| `plugin/src/runtime/` | 运行时引擎：事件驱动自主循环、单轨 `tail` 上下文、10 个正交工具、角色与循环守卫、只读/盲评专家（含停滞/超时补问与退出核实不变量） |
| `plugin/src/ui/` | 终端 UI：会话侧栏、弹窗与 3 视图只读看板（`1 概览 / 2 节点 / 3 产物` + Markdown 全屏阅读器） |
| `plugin/test/` | 按领域组织的单一 Bun 测试套件（核心层、运行时、引擎/专家并发不变量、端到端与看板） |
| `docs/` | 界面截图与历史里程碑验证/评审决议索引（见 [docs/README.md](docs/README.md)） |

## 环境要求

- **OpenCode V2**：宿主兼容声明延续既往决议（兼容至 2.2.5 含；已在 2.2.5 及更早 2.0.18 验证，中间版本未逐个复验，插件不绑死单一宿主版本，运行时不检查版本）。本重构分支的 `bun:sqlite` 单进程插件已另在隔离 `opencode v2.4.1`（内置 `Bun 1.4.4`）宿主下完成冒烟实测。`@opencode/plugin` 与 `@opencode/theme` 仍固定为 `2.2.5`。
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
         "concurrency": 1,
         "specialistFanout": 2,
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
| `/research` | 打开 3 视图只读看板：`1 概览` · `2 节点`（Enter 跳会话）· `3 产物`（Tab 切材料/知识，Enter 全屏 Markdown 阅读） |
| `/research auto <目标>` | 建立并启动自主研究 |
| `/research auto --pause <目标>` | 仅建项暂不启动（适合先配预算） |
| `/research auto [补充指令]` | 恢复暂停的研究，或开启新代重开已停止/结项项目 |
| `/research pause` | 软暂停：停止新轮次与新派发，当前轮自然收尾 |
| `/research stop` | 停止研究、取消排队任务并请求中断活跃会话（需确认） |
| `/research budget` | 查看持久预算；`/research budget <turns\|nodes\|seconds\|cost> <正数\|off> <原因>` 调整限额 |
| `/research retry <节点或任务ID> <原因>` | 为已结束或暂停的节点重新排队执行（需确认） |
| `/research help` | 显示帮助 |

详细机制与 10 个模型工具说明见 [plugin/README.md](plugin/README.md)。

## 数据代际说明（v1 断代）

- 新项目数据存放在 `<项目>/.research/ledger.sqlite3`（Schema v1，11 张表，WAL 模式）与 `<项目>/.research/objects/`（SHA-256 不可变对象存储），节点工作目录位于 `<项目>/workspaces/X-xxx/`。
- 全局会话登记表为 `~/.local/share/auto-research-opencode/registry-v1.sqlite3`。
- 本架构不再内置旧 `schema5`–`16` 与 DSH 0.6.11 原地自动升级逻辑。

## 开发与验证

```bash
make test                         # Bun 单元测试 + tsc 类型检查 + 生产代码行数门禁（≤ 9,614 行）
```

## 许可证

本项目采用 [Apache License 2.0](LICENSE) 授权。
