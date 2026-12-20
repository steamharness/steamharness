# 按任务查找 API 与类型

先选项目形态，再只读取当前任务对应的详细章节。`references/runtime-api-index.md` 是可用 `steamharness.*` 成员的完整名单；下表只负责导航，不另定义签名。公开类型均由 Core 的 `steamharness` 导出，`RuntimeApi` 也可从 `steamharness/runtime-api` 导入。项目中只写 `import type`，运行时函数使用宿主注入的 `steamharness`。

| 要完成的任务 | 首选入口 / 公开类型 | 详细契约与示例 | 验证 |
| --- | --- | --- | --- |
| 在 Studio 新建项目 | `workflow-studio_studio_state`、`workflow-studio_create_local_project` | `steamharness-api.md`「聚合项目声明与交付」；先创建最小模板，默认使用 `~/Documents/steamharness-projects` | 根据 `projectDir`、`projectId` 核对 `get_entries` |
| 新建或调整 Workflow 的多个入口 | `steamharness.defineProject`、`defineExecutor`、`defineEntrypoint`；`EntrypointDefinition`、`ExecutorDefinition` | `steamharness-api.md`「Workflow 与 Executor」；新项目用 `workflow-starter` | `steamharness structure` 检查入口与执行序列 |
| 新建 Bot | `steamharness.defineBot`；`BotDefinition`、`BotExecutorDefinition` | `steamharness-api.md` 的 Bot 契约；`bot-starter` 或 `bot-llm` | structure 后进行隔离运行 |
| 新建有参数与工具的 Bot | `steamharness.defineBot`；`BotDefinition`、`AgentInput`、`AgentOutputPayload` | `assets/examples/bot/index.ts` | structure 检查默认参数和业务工具 |
| 让现有 Bot 支持 Studio 的「用 Bot 打开」 | 在 Bot 入口清单中加 `"folderContext": true` | `steamharness-api.md`「本地 Bot 入口控制」 | 用 `steamharness structure` 或 Studio Control `get_entries` 确认入口声明 |
| 在已有 workflow 中嵌入 Agent 节点 | `steamharness.createAgentNode`；`AgentNodeOptions`、`AgentInput` | `steamharness-api.md`「Agent（pi SDK 能力层）」与「节点」 | 对节点做类型检查及运行 smoke |
| 仅在宿主或测试中构造 Agent executor | `steamharness.defineBot`；`AgentProjectOptions` | `steamharness-api.md`「Agent（pi SDK 能力层）」 | 不把返回对象当作项目的静态声明 |
| 定义 Workflow 主字段、Conversation Quick/Mode/Auxiliary 或联动 | `ParamDeclaration`、`BotParamDeclaration`、`ParamResolverContext`、`ParamResolveResult` | `references/param-panels.md`；`steamharness-api.md`「参数」 | `structure` 检查 `params` 与 `paramLayout.actions` |
| 输出正文、详情或文件 | `steamharness.createOutputNode`、`runStreamNode`、`createOutputItemChunk`；`RunContext`、`RunOutputPayload`、`OutputItem` | `steamharness-api.md`「必需本地类型」与「节点」 | run/json 检查正文 item 与详情 item |
| 处理 Kanban 页面与命名参数 | `steamharness.json.entries`、`configuration.json` | `steamharness-api.md`「Kanban 静态入口」 | 构建产物入口、`structure` 及实际页面就绪状态 |
| 声明独立项目依赖 | `imports`、`exports`、`entries.project(alias)` | `steamharness-api.md`「独立项目依赖」 | `structure` 对照双方能力，未绑定时不执行 |
| 看板调用或嵌入 Bot | `window.steamHarnessKanban.entries.bot(entryId)`、`ask()`、`open()`、`reconnect()`、`client.mount()` | `steamharness-api.md`「调用聚合内 Workflow 与订阅会话」 | 会话共享、原生审批、回执重连与释放 |
| 调用或嵌入另一个看板 | `businessMethods`、`entries.kanban(entryId)` | `steamharness-api.md`「Kanban 静态入口」 | 无页面业务调用、明确实例、卸载与循环拦截 |
| Bot 查询看板或展示卡片 | `context.entries.kanban(entryId)`、`context.ui.present(board)`、`board.tools()` | `steamharness-api.md`「Kanban 静态入口」 | 只读预览、明确选择页面、工具审批与回复归属 |
| Workflow 查询看板或操作页面 | `context.entries.kanban(entryId)`、`board.call()`、`board.instances()`、`board.invoke()`、`context.ui.present(board)` | `steamharness-api.md`「调用聚合内 Workflow 与订阅会话」 | 无页面查询、运行卡片、实例失效、映射循环 |
| Bot 或 Workflow 调用另一个 Workflow | `context.entries.workflow(entryId)`、`operations()`、`context.ui.present(run)` | `steamharness-api.md`、`runtime-api-index.md` | 直接调用不写历史，持久任务按 ID 重连，用户在原生运行页确认 |
| Bot 或 Workflow 请 Bot 处理任务 | `context.entries.bot(entryId)`、`bot.ask()`、`chat.send()`、`context.ui.present(receipt)` | `steamharness-api.md`「本地 Bot 入口控制」 | 独立提问、续聊、按回执重连、用户在目标会话确认 |
| 排查 Kanban 运行时加载失败 | Studio Control `get_kanban_diagnostics` | `steamharness-api.md`「Kanban 静态入口」与「工作流能力工具」 | 实际入口、配置、桥接路由与只读页面方法；无实例时明确未验证 |
| 上传项目文件 | CLI `workspace file-upload/file-download` | `steamharness-api.md` 的项目文件契约 | 按消费端同一路径读回原始字节 |

项目源码的类型提示可以使用 `import type { AgentInput, ParamDeclaration } from "steamharness"`，或 `import type { RuntimeApi } from "steamharness/runtime-api"`。`steamharness` 本身必须来自宿主注入；不要从包中做运行时 import。声明要进入 Desktop 的结构报告时，`defineExecutor` 接收内联对象；`params`、`tools`、`conversation` 和 `tokenUsage` 保持内联字面量。详细字段与限制以对应章节为准。

已有项目先读取现有声明与测试，按正在修改的能力查找；不要为了使用示例而重写项目架构。创建新项目先用 scaffold，再把业务逻辑和声明替换为对应形态。所有本地 CLI 检查遵守 `SKILL.md` 的存储隔离规则。

`BotInputContext` 提供 `ExecutorContext` 的 args 与 paramValues，以及当前运行的 `NodeContext` 资源。宿主嵌入与测试也使用 `defineBot`；项目源码保持内联声明。
