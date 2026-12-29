---
name: steamharness-generator
description: 生成、修改或迁移 steamharness Workflow、Bot 或 Kanban 项目；适用于 executor、HTML 看板、参数配置、标准化 package 元数据，以及因清单或结构校验失败被 Studio 降级为普通文件夹的修复。
---

# SteamHarness 项目生成器

## 核心流程

1. 先区分新建项目和修改已有项目。修改或新增入口时使用目标项目的原目录，不重新创建。steamharness 助手新建项目默认使用 `~/Documents/steamharness-projects/<项目名>`，不得使用 steamharness 助手的工作目录、`.steamharness` 账号数据目录或内置项目构建目录。
2. 先明确项目类型。Workflow/Bot 继续确认输入、输出和运行语义；Kanban 确认静态产物目录、HTML 入口、画面、静态资源以及是否需要命名参数配置。
3. 确认文案语言和国际化范围。生成项目默认采用简体中文的用户可见文案、示例数据、README、错误与页面 `lang`，且默认不创建翻译字典、locale 状态、语言切换、locale 检测或 i18n 依赖，也不自动声明 `multilingual` 或 `multiplatform`。仅当用户明确要求国际化或多语言支持时才适配：先确认默认语言、目标语言和切换方式，再复用项目既有国际化方案或选用成熟兼容方案，并将所有用户可见文本、ARIA 文案、错误及日期/数字格式纳入资源、回退和测试。用户仅提供英文名称、代码标识或单条英文文案不构成国际化请求。
4. 需要选择 API、定位公开类型或寻找项目示例时，先读短索引 `references/task-map.md`，再按其指向读取详细契约；要改参数入口或控件（`kind` / `fields` / `control`），先读 `references/param-panels.md`。
5. steamharness 助手新建任何类型的项目，都先通过 `workflow-studio_create_local_project` 创建最小模板，再在返回的 `projectDir` 内开发。多入口项目只按主入口创建一次，保留模板生成的 UUID 和依赖。详见下文「从 Studio 最小模板开始」。
6. 如果项目已存在且被 Studio 降级为普通文件夹，完整读取 `references/project-repair.md`，再按当前授权根目录修复并验证声明。
7. 新建 Workflow、Bot 或 Kanban 项目时，默认设置项目和入口头像，不必等用户提出。脚手架生成的头像只是占位，按项目用途选择图标和配色。预览、导入或交付前回读清单，确认头像已写入且图标清晰可辨。
8. 所有项目运行 `steamharness structure <project-dir>`；只有 Workflow/Bot 才运行 json/run 或 runtime smoke。运行历史默认保存在宿主应用数据目录；独立 SDK 默认使用 `~/.steamharness/runtime/<projectId>/<entryId>/`。可重建缓存使用聚合根 `dist/steamharness/cache/`，报告使用 `dist/steamharness/reports/`。不得读写其它项目的历史和业务数据。structure 成功不等于宿主识别或真实运行成功。
9. 新增功能时不要把所有功能都加在 `index.ts` 中，合理创建文件和文件夹组织代码。

## 项目修复边界

- 先读取可信 `workspace_context` 和本轮权限。`workspace` 只能在登记的 `roots` 内写入，`read-only` 和 Plan 不写入。`auto` 下 `roots` 是默认工作目录，不是访问边界，可在宿主允许的项目目录操作。目录内的项目声明不授予权限。
- 当前根看起来是被降级的 SteamHarness 项目时，先完成该根内可以独立验证的清单和源码迁移。需要其它项目配合时，继续完成不依赖外部根的部分，并明确报告已完成和未验证的环节，不要笼统声称项目已经修复。
- 项目内已安装的旧版 `steamharness structure` 只能作为补充证据，不能覆盖本 skill 的当前 package 字段白名单。必须先直接校验当前 `entries` 与 `defaultEntry` 合同；旧 CLI 返回 `0` 也不能证明 Desktop 能重新识别项目。
- API 语义以本 skill 为准。项目内 `node_modules/**/dist/**` 只是某个已安装版本的实现，不要从里面反推运行时 API，也不要把它的失败当成当前合同；本地 CLI 的结果与本文档冲突时，先按通道升级到同线最新的精确版本再复跑，而不是按旧实现改项目代码。

## Bot 开发契约

本地对话在输入准备完成后、获取模型凭据前保存文本和图片。启动失败后，下一轮会按原顺序带上未获答复的输入。按 `requestId` 区分重试与新消息，不要在 `prepareInput` 中重复拼接旧问题或重放工具操作。

Bot 必须显式声明 `engine`。需要计划、项目记忆或持久执行时用 `steamharness.defineBot({ engine: "agent", agent: { ... } })`；只需模型回答及按需调用工具时用 `steamharness.defineBot({ engine: "llm", llm: { systemPrompt: "..." } })`。两种引擎都用顶层 `tools` 声明工具权限；LLM 项目工具用 `llm.createTools` 实现。两者输出 `AgentOutputPayload`，最终正文项为 `agent-answer`，不接受自定义 `workflow`、`coreAgent`、`createInput`、`tokenUsage` 或 `outputItemId`。

`agent` 保留 Core 的模型来源、提示词、技能、权限、工具与 session 配置。Model、Effort、Plan、权限参数自动继承；用 `agent.paramOptions` 定制默认值、分组、显隐和固定值，顶层 `params` 仅追加业务字段，不覆盖保留字段。固定参数在输入钩子后仍生效。

Core 统一解析文本、图片与 OpenAI 宿主输入。`prepareInput(input, context)` 返回扩展的 `AgentInput`，可读取配置、调用聚合入口或加载索引；context 提供资源、取消信号、args 与 paramValues。工具工厂 `agent.createTools(context, input)` 和 session 工厂 `agent.createSession(context, input)` 接收准备后的输入。会话队列、durable、recovery、用量和网关由 Core 固定提供；`conversation` 仅定制展示、命令、输入交互和 `recovery.startup: "automatic" | "manual"`。

`onCompleted({ requestId, output }, context)` 接收成功结果的只读快照，返回 void。按 requestId 幂等保存业务回执，不修改输出或再次运行模型。Core 持久化结果与通知状态；通知失败单独报告，恢复只补通知。持久宿主的后续消息也经过输入钩子与完成通知。

Bot 使用 GPT-6.3 Astra 且用户要求持续推理时，在 `agent.effort` 或 `llm.effort` 中指定 `"persistent"`。OpenAI Responses 接口须支持托管 `clock` 或 Codex 兼容协议。保留用户的固定档位选择，不把 `max` 自动升级为持续推理。需要跨进程恢复的任务使用 Agent Bot。

## 当前 API 规则

- 一个根 steamharness.json.id UUID 注册多个 steamharness.json.entries，并指定 defaultEntry。每项含 entryId、type、name、root、entry，可选 configuration/schedulePresets。可注册同类型多入口，根不声明单一类型。entryId 是窗口身份，entrypointId 是 Workflow 操作身份。
- Workflow/Bot 从相对 entry.root 的注册模块加载 executor。Kanban 的 entry 相对聚合根，指向当前源码根的 build/<entryId>/index.html：根入口使用 dist/steamharness/build/<entryId>/，子入口使用 dist/steamharness/entries/<encodeURIComponent(完整 entry.root)>/build/<entryId>/。可重建产物使用聚合根 dist/steamharness/；构建器仅清理自身子目录。
- entryId 不得使用 steamharness、cache、reports、release、tmp 或 Windows 设备名 con、prn、aux、nul、com1–com9、lpt1–lpt9；显式入口路径位于 dist 时必须进入当前源码根对应的 build/<entryId>/，不得占用 generated 或其他入口的输出。打包名称只用单个可移植目录名，源码位置用 --path 指定。下载校验入口与生成清单，拒绝运行数据及未登记产物。
- Bot 和 Workflow 在本地 CLI Web 或 Studio 调用同项目 Bot 时都用 `const bot = context.entries.bot(entryId)`。单次提问用 `bot.ask(text)`，续聊用 `bot.open({ conversationId })` 和 `chat.send(text)`。保存 `conversationId`、`requestId`，用 `bot.reconnect(receipt)` 重连，`await context.ui.present(receipt)` 在回复或运行结果中显示会话卡片。`waiting_for_input` 交给用户在目标会话确认。用完 `chat.dispose()` 释放订阅。仅通过 `bot.tools()` 绑定有明确工具策略的目标，不读 IM、不代审。
- Bot 和 Workflow 都用 `context.entries.workflow(entryId)` 获取同项目 Workflow。`operations()` 列操作，`list()` 查运行历史。按声明传结构化参数：`call(operation, params)` 直接返回结果，`start(operation, params)` 在本地 CLI Web 或 Studio 中创建持久任务。用 `await context.ui.present(run)` 显示运行卡片，用 `open(runId)` 重连。`waiting_for_input` 时交给用户在原生界面处理，不能代审。只有复用当前上下文的已导入定义才用 `runProject()`。
- 一个聚合是一个商品、版本和安装单元。发行所有注册入口、依赖清单及静态产物；安装后由宿主校验身份和授权。普通 npm 依赖按包管理。


- workflow 源码使用注入的全局命名空间，可用的运行时成员只有 `references/runtime-api-index.md` 里列出的那些 `steamharness.*`（该清单由 Core 源码生成，`pnpm test` 校验，不在这里抄第二份）。这些名字之外的 `steamharness.*`（包括自己实现的 helper）不会进入 structure report 的 `definitions.apiCalls`，需要出现在报告里就改用清单里的成员。
- 不要在 workflow 源码中从 `"steamharness"` 导入 runtime API。
- **判断 `steamharness.*` 全局成员是否存在先读 `references/runtime-api-index.md`**：它由 Core 源码生成。`context.files` 与 Kanban 浏览器 Bridge 不属于全局成员清单，文件创建、读取与上传迁移的契约见 `references/steamharness-api.md`，不能因全局清单未列出就判断文件接口不存在。
- 用户要给 Bot 加手册、项目资料或随包分发的技能时，读 `references/steamharness-api.md` 中的「随 Bot 发布只读资料」。用项目根 `resources/` 组织资料，普通技能放在 `resources/skills/`，并说明输入框支持 `@skill:project-resources` 和 `@skill:<名称>`。
- **API 与类型细节只从本 skill 取，不要去项目的 `node_modules` 里翻。** 先用 `references/task-map.md` 按任务定位公开类型、项目示例与详细章节，再读 `references/steamharness-api.md` 中对应契约；运行时成员是否存在以 `references/runtime-api-index.md` 为准。项目源码可从 `steamharness` 或 `steamharness/runtime-api` 使用 `import type` 获取公开类型，但不能导入运行时函数。**不要用 `read` / `grep` / `find` 去读已安装 `steamharness` 的 `dist/*.d.ts` 或打包后的 JS**：那是某个历史版本的构建产物，不是契约，照着它写出来的代码在宿主升级后就会失效，而且这条路会消耗掉大量轮次。bundled 技能不在工作区里，按文件路径 `read` 只会得到 ENOENT——`SKILL.md`、`references/*.md`、`assets/*`、`scripts/*` 一律用 `skill` 工具的 `action: "read"` 读（`path` 省略时读 `SKILL.md`），`action: "list"` 会列出全部文件。
- Workflow、Bot 和 Kanban 的 `package.json` 都必须在 `devDependencies` 中精确固定 `steamharness` 和 `@steamharness/cli` 版本，不能使用 range 或 `workspace:*`。CLI 独立发版，不要假定与 Core 同版本。解析精确版本时读取对应通道的 `dist-tags`，不要用 `latest` 代替指定通道。平台会话、检查点和运行历史默认保存到宿主应用数据目录或用户目录的本地 SQLite；显式选择时才使用 Server 存储。Kanban 不执行 Core runtime，需构建静态产物。
- workflow `package.json` 只保留标准化源码元数据和第三方依赖。不要添加 package 内部的 `start`、`structure` 或 `json` scripts；终端运行应直接调用外层 `steamharness` CLI。
- workflow `steamharness.json.id` 必须是顶层 UUID，不要再使用目录名、包名或 `steamharness.json.id`。新 scaffold 应直接写入固定 UUID；上传、发布和数据权限边界都以这个顶层 UUID 为准。每个注册入口的 `type` 静态声明 `workflow`、`conversation` 或 `kanban`；Workflow/Bot 的 executor 类型必须与注册匹配。
- 在 `interface.ts` 中定义最小本地类型，尤其是 `RunPayload`、`OutputItem`、`RunOutputPayload` 和 `ExecutorResult`，让 workflow 源码保持自包含。
- 所有节点 payload 类型都必须继承或包含 `RunPayload`：`errCode: number` 和 `errMessage: string`。成功输出统一使用 `errCode: 0, errMessage: ""`。
- Workflow 使用内联 `steamharness.defineExecutor({ projectType: "workflow", defaultEntrypoint, entrypoints })`；Bot 使用内联 `steamharness.defineBot({ engine: "agent" | "llm", ... })` 声明其中一种引擎。Bot 的输入、输出、队列和用量无需重复声明，自动恢复仅适用于 Agent。
- Workflow 的 `defineExecutor` 和 Bot 的 `defineBot` 必须接收内联对象并导出为 executor。Workflow 的执行配置属于各 entrypoint；Bot 仅提供引擎配置、静态业务参数、工具权限、会话展示和输入／完成钩子。结构检查不执行这些钩子或工具工厂。
- Workflow entrypoint 是同一项目下可独立启动的扁平入口，不表达强制父子关系。需要组合业务流程时在 workflow 内显式调用 `steamharness.runProject(...)`；不要生成多级入口路径或让子入口先运行默认入口。
- 多入口项目按业务域折叠时，在入口对象上声明静态 `group: { id, title, order? }`。`group` 必须是内联对象字面量且只含这三个属性；`id`、`title` 是非空静态字符串，`order` 一旦声明就必须是非负整数（写 `order: undefined` 也算失败）；同一个 `group.id` 在所有入口上的 `title` 和 `order` 必须逐字一致。分区只影响 Desktop Run 区和 CLI Web 的折叠展示，本地 CLI、MCP 和 OpenAI 接口 仍只按 `entrypoint.id` 执行；不要把业务层级编码进 `group.id`。单入口或不需要分组的项目不要声明 `group`。
- 需要被宿主识别的失败、暂停和取消必须抛 `steamharness.HarnessError({ type, message, nodeName?, metadata? })`，类型取 `input_validation`、`execution_aborted`、`user_input_required`、`tool_permission_denied`、`node_execution`、`provider_call`、`project_execution`、`stream_interrupted`。普通 `Error` 只会被归类成 `project_execution`；`runNode` 抛出的 `user_input_required` 与 `execution_aborted` 必须原样向上传递，不要吞掉或包装。
- 在根 `steamharness.json` 和各入口声明中写入 `projectCard`。单入口与项目使用相同头像。新建多入口项目或给项目新增入口时，尽量为项目和各入口选用不同的图标。同类型入口也按职责区分，不要只换底色。根目录入口写在 `entries[].projectCard`，子目录入口写在子目录的 `steamharness.json`，不要给父清单里的子目录引用添加字段。
- 根据用途选择注册的 `icon`，例如文档整理用 `file-text`、数据查询用 `database`、代码审查用 `git-branch`。`iconColor` 和 `iconBackgroundColor` 用对比鲜明的 `#RRGGBB` 颜色，不同项目避免重复同一组合。遵循用户指定的样式，修改已有项目时保留自定义头像。完整字段见 `references/steamharness-api.md` 的「项目卡片」。
- 音频输入用 `type: "file"` 加 `control: "audio"` 和可选 `audio: { maxDurationSeconds, maxBytes }`；音频参数必须单文件、不能声明 `options`、不能放进 Quick，限制值必须是正的有限数（`maxBytes` 必须是正整数）。Bot 视频附件只有在 `conversation.attachments.videos: true` 时才走 `--videos`，否则继续走 `--files`；视频输出使用 `contentType: "video"` 的 item，`content` 为 `{ src, mimeType: "video/mp4", name, durationMs?, format? }`，`src` 只接受 `data:video/...;base64,...` 或 `http(s)` URL。
- 图片参数沿用 `type: "file"`、`accept` 与文件引用 JSON，用内联 `image: { crop: true, minWidth, minHeight, maxWidth, maxHeight }` 开启上传前裁剪。尺寸为可选正整数像素，最小值不超过对应最大值；裁剪不固定比例，确认后等比缩放并按需补白边，取消保留原值。省略或 false 关闭编辑器，终端直接传入的文件引用仍由工作流校验。
- Bot 自动支持宿主 OpenAI Responses 输入与标准输出，不声明 outputItemId，也不重复写入宿主管理的 transcript。
- 需要 LLM 的自定义节点用 `steamharness.createLLMNode({ name?, provider, mapInput, mapOutput?, historyLimit?, metadata? })`（非流式）或 `steamharness.createLLMStreamNode({ name?, provider, mapInput, historyLimit?, metadata? })`（流式）；在节点内部解析 provider 时用 `steamharness.getLLMProvider(context, nodeName, source?)`，它会按「节点名绑定 → source → 默认 provider → `context.providers.llm` → fallback 引用」解析并自动上报 token usage。用户从 Server 账户选择模型时优先 `getServerLLMCredentials`，并在未显式指定模型时使用凭据的 `defaultModelId`。
- Workflow 确实适合后台定时运行时，可在 `注册入口的 schedulePresets` 声明建议计划。每项使用唯一静态 `id`、标题、可选 `description`、现有 `entrypointId`、IANA 时区、`window-interval` 或五字段 Cron，以及 JSON `paramValues`；最多 20 项，`title` ≤100 字符，每天最多 12 个窗口，`intervalMinutes` ≤1440，`weekdays` 取 1–7（1 为周一），未知字段会被拒绝。宿主只展示并要求用户确认，不能因导入项目自动启用。Bot 和 Kanban 禁止声明该字段。计划参数不支持日期占位模板，需要动态日期时由 Workflow 按业务时区读取当前时间。
- Workflow 导出具名 workflow 与 executor；Bot 导出 `const executor = steamharness.defineBot({...})`，默认导出 executor。
- 用户可见输出必须使用 output node。当前协议是 `RunOutputPayload.items: OutputItem[]`；不要生成顶层 output `content` 作为可见聚合输出。使用 `steamharness.createOutputPayload(...)`、`steamharness.createOutputItem(...)`、`steamharness.addOutputItem(...)` 和 `steamharness.createOutputItemChunk(...)`，不要手写 id 或旧式 Markdown details 块。
- 数值辅助输出使用 `display: { type: "ring", placement: "composer-right" }` 和 `content: { value, total?, unit? }` 可固定到 Bot 输入栏右侧；使用跨轮稳定的 item id 更新。Core Agent 的上下文用量使用此标准协议，不另写 context 专用宿主逻辑；省略 placement 时圆环在输出列表中展示。默认 Markdown/text 主回答仍直接平铺。
- Core Agent 的圆环标题统一为“上下文窗口”。优先显示最新有效的模型用量，保留缓存和推理 token，只有当前上下文没有有效计数时才估算。使用 `getContextUsage()` 查询，`updateContextUsage({ used, total })` 提交绝对测量值。程序可从 `context_usage` 的 `usage.source` 读取来源，界面不标来源。累计计费用量由 `host.reportUsage` 按每次响应上报，不能代替当前上下文大小。
- 编写自定义对话宿主时，按会话保存草稿，勿让切换页面等待旧会话的写入。增量读取、租约和完整备份见 `references/steamharness-api.md` 的“本地对话增量存储”。普通 Bot 项目沿用宿主提供的历史存储。
- Agent 的持久扩展用公开 registry/task/doc/hook API；延迟工具目录、Code Mode 和远端 ExecutionEnv 均由 session 显式启用，调用仍经过授权和审批，执行目标不回退到本机。任务检查点、计时、资源释放、自定义存储及离线备份契约见 `references/steamharness-api.md` 的 Agent 章节；不要直接依赖 Pi SDK 或另写持久执行引擎。
- 手动 `/compact` 总结全部已有上下文，自动压缩才保留最近对话；使用 Core 的压缩状态。持久会话从 `turns[].items` 读取 `compaction` 记录，用 `content.auto` 区分自动和手动请求。只有正常结束的非空摘要才替换真实 transcript，失败、截断或取消时保留原始记录，不得将不完整摘要当作成功结果。
- 默认对所有用户可见 output node 使用流式输出。定义 `steamharness.createOutputNode({ async *stream, format })`，并用 `steamharness.runStreamNode(...)` 执行。叙述文本、LLM/AI/agent 正文、最终答案和普通状态文案优先直接 `yield "文本"`，让 runtime 自动生成 inline `Output` item；只有工具调用、trace、日志、调试 JSON、文件/音频描述等结构化辅助信息才使用 `steamharness.createOutputItemChunk(...)`。流式输出能让 本地 CLI Web 渐进渲染，并让平台用最终 report 替换 live items，避免重复内容。非流式 `steamharness.runNode(...)` 只保留给确定瞬时完成或不属于用户可见文本的输出。
- 默认让所有用户可见 output item 直接展示。不要把叙述文本、项目介绍、状态更新、最终答案、分支结果或已完成任务摘要包在 collapsed/details 块里。AI/LLM/agent 正文必须渲染为 inline `Output`：`title: "Output"`、`contentType: "markdown"` 或 `"text"`、`collapsed` 不是 `true`、没有 `metadata`、没有 `icon`/`iconPreset`。如果为了稳定 live/final 合并必须手动创建正文 item，也必须保持这些字段；不要给正文加 `metadata.kind = "answer"` 之类标记，因为 shared UI 会把带 metadata/icon 的 item 当成 detail/block。手动创建正文 item 时不能跨工具调用一直 patch 同一个正文 item；遇到工具调用前先结束当前正文段，工具完成后的后续 AI 文本重新创建新的 inline `Output` item，确保最终 `items` 顺序与事件顺序一致。工具调用才应该创建 detail item，并用 `metadata: { kind: "...-tool", status: "running" | "success" | "failed" }` 加 `iconPreset` 展示进行中和完成状态。
- 只有 workflow 必须暂停等待人工回答并在同一 run 中恢复时，才使用 `steamharness.createUserInputNode(...)`。它的 `params` 复用与所选 entrypoint（Bot 则为 executor）相同的 `ParamDefinition` 结构，不要发明第二套表单 schema。字段由外部 agent 或当前节点输入动态产生时，保留静态 `params` 默认定义，并用无副作用、对同一输入保持确定性的 `resolveRequest(input, context)` 返回本次 `title`、`description`、`params` 和 `defaultValues`；恢复同一个 requestId 时字段名和 option value 必须稳定。
- 当业务逻辑需要在 Diagram 中明确呈现为分支时，使用 `steamharness.runIf(input, context, { name, branches, else })`。尽量让 `branches` 和 `else` 保持静态对象或数组字面量。
- 当重复业务步骤需要在 Diagram 中明确呈现为循环时，使用 `steamharness.runFor(input, context, { name, items, run, maxIterations })` 或 `steamharness.runWhile(input, context, { name, condition, run, maxIterations })`。
- 当 workflow 需要复用另一个 imported workflow，且父 workflow 拥有最终 conversation 写入或可见输出时，使用 `steamharness.runProject(...)`，只在确有桥接需求时设置 `conversationMode: "shared-readonly"`、`outputVisibility: "hidden"`。
- 当业务阶段需要在本地运行界面中显示计时卡片时，使用 `steamharness.createTimerNode(...)` 加 `await steamharness.endTimer(timer, context, { status, message })`。
- 业务配置统一在项目配置面板管理，用 `steamharness.getConfig(name)` 或 `context.config` 读取运行快照；`configuration.json` 声明 fields、原生默认值、说明和敏感标记。不生成或加载项目 env 文件，不回退读取 `process.env`。Server 部署和 Studio 内部通信变量由宿主管理。
- 本地运行生成文件时使用 `context.files.createFile({ name, mimeType, buffer, kind })`；需要保存到服务器时显式使用服务器文件存储或 CLI `workspace file-upload`，数据写入独立校验成员权限。
- Bot workflow 使用 `context.conversation.getValue()`、`context.conversation.setValue(key, value)` 和 `context.conversation.appendMessage(...)`；不要使用旧的 `getState()` API。
- Bot 自动提供持久输入队列和恢复；后续输入按原生会话控制协议处理，不能通过项目配置关闭。
- 项目需要 Agent 对话时使用 `steamharness.defineBot`；输入处理放在 `prepareInput`，业务回执放在只读 `onCompleted`。参数继承与字段定制见 API 参考的 Bot 契约。
- Workflow 需要一段 Agent 执行时，用 `steamharness.createAgentNode` 和 `runStreamNode`；读取 `output.items` 交给下游节点，或直接返回 `output`。保持入口为 Workflow，不为了使用 Agent 改成 Bot。普通 Workflow 不启用持久对话，`plan` 模式返回计划，业务问答另用 `createUserInputNode`。需要工具时在 `defineEntrypoint` 注册，再通过节点选项允许调用。
- 需要项目档位选择 Agent 模型时，明确设 `modelSource: "project"`。若要继承 Studio 设置则保留默认模式，不要求用户填写隐藏的项目模型字段。验证模型调用前先在目标入口确认实际来源和档位；Studio 中可通过配置工具查询系统模型目录、按版本写入引用并读回，无需复制其它项目的模型或索取系统 AI 密钥。
- 如果 workflow 业务逻辑需要 LLM，使用全局 LLM helper，例如 `steamharness.createLLMProviderRef(...)`、`steamharness.createLLMProviderFromConfig()`、`steamharness.getServerLLMCredentials(...)`、`steamharness.createLLMStreamNode(...)` 和 `steamharness.createQuestionClassifierNode(...)`。用户从 SteamHarness Server 账户配置中选择 provider/model 时，优先使用 `getServerLLMCredentials`，不要把真实上游 Key 写入 workflow 参数或环境变量。联网搜索必须在 `credential.modelDetails` 中找到当前模型，并检查其 `capabilities.webSearch`；只有明确为 `true` 时才能调用 `createProvider({ model, webSearch: true })`，workflow 不要自行按模型 ID 推断。只接受 HTTP base URL 的 agent SDK 使用凭据对象的 `startLLMProxyBridge({ signal })`，并在 `finally` 中关闭桥；兼容方法 `startOpenAIProxyBridge()` 仅用于 OpenAI Responses。

## 依赖安装与环境

- steamharness 助手和其它开发 agent 处在开发者侧，运行在用户本机的项目目录里。依赖没装不是停下来的理由：先判断环境，再决定装还是停。
- 安装前确认本轮权限允许写入目标项目，包管理器可用，且确实需要安装才能构建或验证。满足条件后说明原因，在返回的 `projectDir` 中按项目声明安装一次并重跑检查。保留 Studio 模板选定的依赖，不因项目位于 Documents 下就切回 steamharness 助手目录。
- 安装只补「缺」，不动「依赖图」：只运行 `<manager> install`，并优先使用与现有 lockfile 对齐的不可变模式（`pnpm install --frozen-lockfile`、`npm ci`、`yarn install --immutable` 或等价形式）。不得 `add`、`remove`、`update` 或 `upgrade` 任何依赖，不得修改 `package.json` 里的依赖版本，不得创建或改写 `build` 脚本——这些是设计决策，必须先问用户。只有当不可变模式因为 lockfile 与 `package.json` 不一致而失败时，才退回普通安装让包管理器补齐 lockfile，并在结论里说明 lockfile 变了什么。
- 环境不满足时不要绕路：没有可用包管理器、无网络、目录只读或运行在不可写的宿主沙箱里时，保留真实错误，说明哪一步、哪个版本没有验证，不要改用其它 registry、手工下载 tarball、往 `node_modules` 里塞包，也不要为了绕开缺失的依赖去改项目源码。

## 本地 CLI 与服务器身份

- Studio 启动的项目和内置终端使用 Studio 账户会话；独立 CLI 使用自己的登录配置。使用当前环境实际可用的 `steamharness`，不假设旧 Desktop 工具存在。
- 判断上传与发布目标时读取 `steamharness workspace status` 的 `effective` 字段，包括有效 serverUrl 与来源 env / flag / file / default。`serverUrl` 只表示 CLI 保存的登录，不能据此推断当前调用的目标。

## Kanban 项目

- Kanban 注册项的 `root` 和 `entry` 必须是使用 `/` 语义的安全相对路径，禁止绝对路径、盘符、上级目录和越界链接。`entry` 指向构建产物 `.html`，iframe 资源限定在其产物目录内。
- Vue、React、Vite 等构建工具由项目开发者维护，SteamHarness Desktop/Server 宿主不会自动安装依赖、运行构建或连接 dev server。使用本 skill 修改框架源码时，steamharness 助手或其它开发 agent 属于开发者侧：如果 `package.json` 已定义非 watch 的一次性 `build` 脚本，完成源码修改后必须执行该脚本，使注册的 `root` / `entry` 与源码一致；依赖缺失时按「依赖安装与环境」判断环境并补齐，而不是跳过构建。
- 执行构建前先读取脚本内容，优先使用 `packageManager` 声明的包管理器，否则按现有 lockfile 选择，并只运行现有的 `<manager> run build`。禁止启动 `dev`、`watch`、`serve`、HMR 或任何长期占用端口的任务；安装的许可条件与边界（只补缺、不改依赖图、不编造构建脚本）以「依赖安装与环境」为准。
- 构建完成后必须确认聚合根下的 `<entry>` 存在，再运行 Kanban structure 检查。构建脚本缺失、依赖装不上、脚本实际是 watch 任务或构建失败时，保留真实错误并明确说明预览产物未更新，不能声称预览已经更新；直接修改产物目录内静态文件时不需要额外构建。
- 项目需要单独选择子 Agent 模型时，声明 `control: "agent-model"` 的非敏感单字符串字段，空值跟随、非空保存已有模型条目 ID；用 `session.subagents.modelConfiguration` 绑定并复用现有 AI 模型列表。首版所有子 Agent 共用一个选择，不另建凭据表单或多选。
- 只允许系统 AI 的项目在 `configuration.json` 显式声明 `STEAMHARNESS_AGENT_MODELS`（`type: "json"`、`control: "ai-models"`、`allowThirdParty: false`、`defaultValue: []`、`secret: true`），并保留模型字段的发布结构；不要生成自定义 URL/API Key 直连分支。省略限制时仍可添加第三方模型。
- 底图、初始化文件等文件配置声明 `type: "file"` 和 `accept`，由项目配置面板选择并上传到服务器；不要将文件配置降级为要求用户填写引用的 JSON 文本框。单文件保存服务器元数据对象，多文件保存引用数组，文件内容和本机路径不进入配置。
- 无声明字段时生成 `{ "version": 1, "fields": [] }` 的 `configuration.json`。三种类型始终保留项目配置入口，用户可以添加自定义字段。
- Kanban 页面必须同时适配全屏工作区、手机、平板和 Bot 对话卡片中的小预览；“小卡片”是对话资源卡片内的 Kanban 页面，不是另一种设备。Desktop 标题栏提供全屏（默认填满可用区域）、手机 `390×844`、平板 `768×1024`、小卡片 `360×200` 的真实 iframe 视口；对话卡片的实际宽高还会随容器变化，至少覆盖 `340–500px` 宽及 `180–200px` 高的紧凑场景，不能只适配这几个固定数字。
- HTML 声明 `meta name="viewport" content="width=device-width, initial-scale=1"`，以页面自身 iframe 的宽高进行响应式布局，使用 CSS media/container query、弹性布局或 ResizeObserver；不要依赖父窗口尺寸、设备 UA、固定桌面最小宽度或整页缩放。手机与平板保持核心功能可操作；小卡片优先呈现主要内容与必要操作，收敛页头、留白和次要面板，长内容在有界区域滚动，不能出现文字重叠、控件越界或只有空白首屏。图像、地图和 canvas 随容器重新测量并保持可检查的内容。
- 手机、平板和小卡片预览均可拖动或输入宽高，并可恢复当前模式默认尺寸；不能把模式与某一固定尺寸绑定。宿主切换或调整尺寸不重载页面或切换命名配置；页面的 resize 处理必须保留草稿、选择、存储状态和进行中的图片/文件请求。布局变化不能重建业务数据或重复提交上传与保存，卸载时清理尺寸监听。
- 页面通过 `window.steamHarnessKanban.getPresentation()` 读取 `{ mode: "fullscreen" | "phone" | "tablet" | "card" }`，监听 `steamharness:kanban-presentation-change` 的 `CustomEvent.detail` 更新展示状态；实际 Bot 卡片也使用 `card`。这不是业务参数，不能切换配置或通过宽高猜测模式。地图、图片等内容预览或用户指定的只读小卡片应隐藏页头、工具栏、侧栏、详情和编辑浮层，关闭绘制、实体拖动及修改快捷键，让主要内容占满画布并随容器适应取景；返回其它模式时恢复编辑状态。
- 参数项目使用 `{ "version": 1, "params": [...] }`。字段直接复用 executor 参数定义，支持 string、number、boolean、positional、file、枚举和多选；file 必须使用平台文件引用，页面不能读取本地绝对路径。
- `configuration.json` 只承载同一页面的视图或行为配置，例如标题、主题、过滤条件和显示模式。任务、卡片、记录等页面业务数据应在页面中提供相应操作；不要把业务列表编码成逗号分隔 textarea。
- 页面通过 `window.steamHarnessKanban.getConfiguration()` 读取 `{ id, name, params }`，并监听 `steamharness:kanban-configuration-change` 的 `CustomEvent.detail` 实时重绘。配置切换时 iframe 不会重新加载；异步读取旧配置数据时使用请求代次，禁止旧响应覆盖新配置。
- 用户需要 Agent 查询或操作页面时，通过 `window.steamHarnessKanban.methods.register({ name, description, inputSchema, readOnly? }, handler)` 注册业务白名单方法，保存返回的注销函数并在卸载时调用。handler 接收 JSON 对象与 `{ signal, configuration, presentation }`，自行校验业务参数并返回 JSON；检查取消信号，配置 ID 变化后按新配置重新注册。不要依靠全局函数名、模拟按钮或自建消息协议。steamharness 助手先用 `steamharness-kanban_kanban_methods` 的 `action: "list"` 发现方法和具体实例，再用该实例的 `instanceId`、`configurationId`、`method`、`args` 调用；主区、Dock、对话卡片独立，不能因项目 ID 相同而误控其它预览。超时后先查询状态，禁止自动重试相对缩放、平移或写入。此 capability 需要已启用的 Desktop 本地宿主桥，独立 CLI/Server 和托管 Web 不具备页面连接；详细限制见 API 参考。
- 页面需要持久业务数据时，由项目自行定义可用的存储方案，并在 README 中说明保存、隔离和失败行为。预览 iframe 使用 `allow-scripts` sandbox，无法直接访问浏览器 `localStorage`。
- Bridge 调用必须处理 Promise reject。聚合 Workflow 调用 120 秒超时；直接打开 `index.html` 时 Bridge 不存在，仍应提供明确的只读状态，不能因此阻塞首屏。
- HTML、CSS、JS、图片和字体必须使用产物目录内相对路径，不能通过 `..` 读取源码或项目元数据。ES module、动态 import、WASM 和 `fetch()` 可以读取宿主自动续期的短期预览 capability 下的同源产物，页面不应缓存或解析 capability URL；页面运行在 `sandbox="allow-scripts"` 和离线 CSP 下，不能请求公网、父页面 DOM、Node/preload、弹窗、下载或顶层导航。
- 上传清单只由项目根目录 `.steamharnessignore` 控制，`.gitignore` 不参与。规则支持目录、glob、`**` 与 `!` 反向包含；缺失或空规则会上传全部普通文件。`.steamharnessignore` 必须是普通文件（符号链接会被拒绝）且为 UTF-8；自身始终上传，`package.json`、根及所有登记的子 `steamharness.json`、项目入口和已有 `configuration.json` 不得被忽略。Workflow/Bot 的必备上传路径包括 `package.json`、`steamharness.json` 与登记的入口文件。Kanban 规则不得排除实际 `artifactDir`；是否把产物提交 Git 与是否上传无关。
- 必须验证没有参数时的全幅布局、有参数时的命名配置、配置事件更新，以及全屏、手机、平板和对话小卡片的宽高适配；覆盖 760px 以下与低高度卡片布局，确认内容不溢出或重叠，尺寸切换保留页面状态。

## 有账号的 Kanban Web 应用

仅完整 H5 需要存储、API、WebSocket 或麦克风时才显式声明 `webApp: { service: "example.chat", permissions?: ["microphone"] }`。它只适用于 Kanban，仍加载打包的本地 H5。普通 Kanban 保持原沙箱。清单不得携带 API URL、宿主 token 或任意网络权限。

宿主必须按项目 UUID、入口 ID 与 service 注册唯一提供器，通过可信 stdio 传递项目专用会话与固定代理目标；页面只读 `window.steamHarnessWebApp`，以 `apiBase` 请求自己的服务，将 `session` 保存在内存。切换账号、Server 或退出会关闭旧 origin 与连接。麦克风仍需显式授权。旧 CLI 必须升级；独立 CLI 和 Server Web 静态预览不提供统一账号会话。具体合同见 `references/steamharness-api.md`。

## Executor 参数

- 新 Workflow 有用户输入时，应在 `steamharness.defineEntrypoint({ params, createInput })` 中声明；Bot 继续在 executor 上声明，让本地 CLI 和 CLI Web 共享相同参数语义。
- Workflow 的 `params` 必须是 entrypoint object 内部的静态数组字面量；Bot 的 `params` 保持在 executor object 内。静态结构分析只读取字面量字段。数组中可按顺序写多个 `kind: "auxiliary" | "quick" | "mode" | "slash"` 入口；Mode/Slash 仅用于 Bot。Auxiliary/Quick 的 `fields` 也是内联字段数组，源码字段不写 `panel`。结构报告会展平字段并用 `paramLayout.actions` 保留入口顺序。
- 每个 param 应包含稳定的 `name`、`flag` 和 `type`。支持类型为 `"string"`、`"number"`、`"boolean"`、`"positional"` 和 `"file"`。
- 长文本参数使用 `control: "textarea"`，让本地运行界面显示多行输入。
- 日期参数使用 `type: "string"` 和 `control: "date" | "time" | "datetime" | "date-range"`；固定格式分别为 `YYYY-MM-DD`、`HH:mm:ss`、本地 `YYYY-MM-DDTHH:mm:ss` 和闭区间 `YYYY-MM-DD/YYYY-MM-DD`。只放在主字段或 Auxiliary，不用于 Quick，不声明 `options` 或 `multiple: true`，也不通过 resolver 返回 option 补丁。无效值会阻止宿主提交，生成 workflow 时应给出合法默认值或保留空值。
- 高频枚举参数放进 `kind: "quick"` 的 `fields`，并用 `summary` 显式指定摘要字段；每个 Quick 声明产生一个独立入口，组内字段使用 `control: "select" | "radio" | "checkboxes"`。同一个 Quick 内可放多个字段，多个 Quick 按声明顺序排列，重置只影响本组。业务输入从 `createInput({ paramValues })` 读取结构化单值或多选数组。
- 偶尔修改的字段放进 `kind: "auxiliary"` 的 `fields`；每个 Auxiliary 是一个可收缩面板，允许声明多个。Bot 中单击轮换的模式声明为 `kind: "mode"`，要求至少两个 `options`，名称可以是任意稳定字段名。完整呈现及限制见 `references/param-panels.md`。
- Bot 的 `/` 菜单使用 `kind: "slash"`，声明 `name`、`flag` 和 `type: "string" | "boolean"`，不写 `control`、`panel` 或 `multiple`。单选使用 `options`，选项 `command` 默认取 `value`；boolean 的参数级 `command` 默认取 `name`，选择后切换开关。命令在项目内唯一且匹配 `/^[a-z][a-z0-9_-]*$/`，选择只更新参数并消费命令文字，不发送消息。输入框外底部文字使用静态 `conversation.footer`，每项二选一 `{ text, localizedText? }` 或 `{ param }`，可加 `when: { param, value }`；内容为纯文字。steamharness 助手默认 Build，以 `/plan` 切换并按条件显示 Plan 模式提示，不增加专用宿主判断。
- 需要参数互斥或联动时，定义无写入副作用、幂等的 `resolveParams({ draftText, paramValues, trigger })`，返回值、可见性、禁用状态、`resolvedOptions` 或 option 状态补丁；初始化以及 main、Advanced、Quick 的 Form 参数变化都会触发。互斥字段隐藏时必须同时返回 `{ visible: false, value: null }`，因为只隐藏不会清空旧值，旧值仍会进入 args。Raw 模式初始化补丁只更新对应已声明参数，其它 Raw 参数保持不变。`resolvedOptions` 数组替换静态选项，`null` 恢复静态选项。只有联动确实依赖主输入文本时，才在相关参数上声明 `resolveOnInput: true`；不要在该回调中写持久存储或文件。确需读取服务器动态目录时只能调用支持 `AbortSignal` 的只读 API，例如 `steamharness.getServerLLMCredentials({ signal: abortSignal })`。
- 平台托管运行附件使用 `"file"` params。workflow 期望 file references 时，包含 `multiple`、`accept` 和 `format: "json"`，并在 `createInput` 中解析 JSON 字符串。
- 同步维护对应 entrypoint（Bot 则为 executor）的 `params`、`createInput({ args })`、输入类型和 README 命令。
- 用户输入节点的 `params` 是独立的等待表单，继续声明普通字段，不使用 executor 的 Auxiliary/Quick/Mode 分组。保持名称稳定，因为提交答案会存储在 `values[param.name]` 下。
- Bot 的用户输入交互使用静态 `conversation.userInput`：`hideComposer` 默认 true，待回答期间隐藏主输入区，确认答案或停止后恢复并保留草稿，可设 false 保留输入区。答案影响参数时声明 `effects: [{ when: { type?, nodeName?, values? }, params: { ... } }]`，按请求 `metadata.type`、节点名和已确认的答案匹配，至少一个条件、多个条件须全部匹配；只更新已有参数，boolean 用字符串，后项覆盖前项。steamharness 助手批准计划关闭 `/plan` 也通过该通用声明实现，不在宿主中加入 Plan 特判。
- Boolean params 为 true 时只追加 flag。Positional params 会追加到 argv，仍应包含稳定的 `flag` 供静态提取。
- File params 追加 `flag` 加 file references JSON 字符串；在 workflow 内用 `steamharness.createFileInputNode(...)` 解析这些 references。

## 编辑检查清单

- 输入变化：同步更新输入类型、`params`、`createInput`、README 示例，以及任何 parser nodes。
- 输出变化：同步更新 payload 类型、output node `format`、inline 正文 item 与工具/detail item 的边界、README 输出示例，以及 tests/smoke 命令。LLM/agent 正文回归测试要断言正文 item 没有 `metadata`/`icon`/`iconPreset`；工具调用测试要断言同一个工具 item 从 `running` patch 到 `success` 或 `failed`。
- 节点变化：优先使用显式 `steamharness.runNode` / `steamharness.runStreamNode` 串联；用户可见分支用 `steamharness.runIf`；用户可见循环用 `steamharness.runFor` / `steamharness.runWhile`。
- 可调试节点变化：用静态数组字面量把稳定节点注册到对应 entrypoint 的 `registry`；Bot 仍使用 `executor.registry`。
- 外部服务变化：用 `steamharness.getConfig(name)` 读取配置，将字段定义加入 `configuration.json`，README 说明字段用途；敏感字段不写真实默认值。项目 package 只声明真正使用的 npm 依赖。
- Package 变化：保持 Core/CLI 精确 dev dependency 与真实第三方依赖，并用根目录 `.steamharnessignore` 显式选择上传文件；不要依赖 `.gitignore` 或宿主隐式排除生成产物、secret、cache、`node_modules`。
- 定时预设变化：确认每个 `schedulePresets` 项引用现有 entrypoint，时区与触发规则有效，`paramValues` 符合入口静态参数；同步 README，并用 structure 检查预设目录。预设不能代替 Workflow 内部的日期和幂等处理。
- Kanban 框架源码变化：读取现有 `build` 脚本，依赖缺失时按「依赖安装与环境」判断环境并补齐，再执行一次性构建，确认注册的 `root` / `entry` 存在且 structure 通过；不要启动 dev/watch server，也不要把旧产物当作验证结果。
- 绑定阶段变化：如果用户要把本地 workflow 接到 server，提醒他保留顶层 `steamharness.json.id` UUID；Desktop/CLI 已支持向 server 创建项目并把返回的 UUID 写回该字段，不能再从目录名推导远程项目 ID。

## 运行时排查

只有在调查本地运行、外部 CLI 副作用、第三方回调或服务器源码与数据访问问题时使用本节。普通 scaffold/edit 流程不需要加载本节。

本地静态和运行时检查：

```bash
# 静态检查不访问外部服务；运行检查须使用专用 Server 测试身份。
steamharness structure <workflow-dir>

STEAMHARNESS_FILE_STORE_DIR=<user-data-dir>/files \
steamharness json <workflow-dir> --conversation-id <id> -- --dry-run --payload '<sample-json>'

NODE_PATH=<repo-root>/node_modules pnpm -C <repo-root> exec tsc -p <workflow-dir>/tsconfig.json --typeRoots <repo-root>/node_modules/@types
```

遇到存储失败时检查目标 Server、当前账号、项目/入口、绑定、授权、schemaHash 与已安装版本。不要删除数据目录或切到本地存储掩盖错误；网络恢复后只恢复已提交记录。

**没有任何输出、退出码为 0，都不等于通过。** CLI 的入口判断比较的是解析软链接之后的 `import.meta.url` 和未经解析的 `process.argv[1]`，所以在 pnpm 这类把包软链进 `node_modules/.pnpm` 的安装方式下，命令可能什么都不打印就返回 0（`@steamharness/cli@0.2.4-20260917002` 上可复现；npm 的实体安装目录不受影响）。解读任何检查结果之前，先用 `--help` 或一条必然失败的输入确认命令真的执行了——把「空输出」当成「全过」，会把排查方向整整带偏一轮。

检查服务器保存的源码版本时，打包、上传、发布并查看 versions；这些动作不会执行项目代码：

```bash
steamharness workspace pack <workflow-name> --path <workflow-dir> --output /tmp/<workflow>.tgz
curl -X POST -H 'Authorization: Bearer <server-token>' -H 'Content-Type: application/gzip' -H 'X-SteamHarness-Package-Name: <workflow>.tgz' --data-binary @/tmp/<workflow>.tgz http://localhost:<port>/api/projects/<workflow>/package
curl -X POST -H 'Authorization: Bearer <server-token>' -H 'Content-Type: application/json' -d '{"releaseLog":"publish source snapshot"}' http://localhost:<port>/api/projects/<workflow>/publish
curl -H 'Authorization: Bearer <server-token>' http://localhost:<port>/api/projects/<workflow>/versions
```

服务器连接异常时检查 `health` 和服务日志；项目运行日志只在本地宿主查看：

```bash
curl -i http://localhost:<port>/health
tail -200 server/.data/logs/server.log
rg '<requestId>|postgres|database|storage' server/.data/logs/server.log
```

通过外部 CLI 或 API 发送格式化消息时，先发一条小型 smoke message，再判断 workflow 格式是否正确：

```bash
<message-cli> --help
<message-cli> <send-command> --markdown '**smoke test**'
```

## 从 Studio 最小模板开始

1. 用 `tool_search` 查找 Studio Control 工具，调用 `workflow-studio_studio_state`，从 `projectCreation.templates` 中选择与主入口对应的最小模板。Workflow 用 `workflow-starter`，有工具的 Agent 用 `bot-starter`，直接调用模型用 `bot-llm`，看板用 `kanban-starter`。
2. 调用 `workflow-studio_create_local_project`，例如 `{ "name": "reading-board", "templateId": "kanban-starter" }`。默认省略 `parentDirectory`。只有用户指定其它位置时才传已存在且有权限的绝对父目录，项目名不能是路径。
3. 确认 `created: true`，使用返回的绝对路径 `projectDir` 编辑、准备依赖和验证。目录冲突时不覆盖；工具不可用、权限不足或模板加载失败时说明原因，不回退到手写骨架、Python 脚本或私有目录。Plan 和只读模式不创建项目。
4. 预览或导入前用 `workflow-studio_get_entries` 核对 `projectDir`、`projectId` 和实际入口。只在用户要求导入时调用 `workflow-studio_import_local_project` 并确认 `imported: true`。

在 Studio 以外独立使用本技能时，`scripts/create_workflow.py` 可供手动生成 Workflow 或 Bot；不要将它用作 Studio 的备用创建路径。

按模板和任务检查相关文件：

- `steamharness.json`：项目 UUID、名称、版本、defaultEntry、显式 entries、projectCard、projectInfo；子入口仅在父 entries 登记后生效。
- `package.json`：保留 Studio 模板提供的 Core/CLI 依赖，包括指向项目内归档的 `file:` 引用；按需添加第三方依赖。
- `.steamharnessignore`：上传文件的唯一忽略规则；默认排除编译输出、缓存、报告、发行目录和临时文件。
- `configuration.json`：为所有业务配置声明字段和安全默认值；无字段时使用空 fields。实际值不进入源码，由面板及 Studio Control 管理。
- `interface.ts`：本地 `RunPayload`、`ExecutorResult`、输入类型、输出 payload 和输出结果类型。
- `index.ts`：全局 `steamharness.*` 节点、具名 workflow、带静态 params 的 executor、默认导出。
- `README.md`：真实 structure、run 和 JSON report 命令。

## 验收

- workflow 项目结构命令能识别 nodes、params 和 registry，且没有 violations。
- executor 命令能显示用户可见输出，且源码 package 精确记录用于兼容判断的 Core 与本地工具 CLI 版本。
- JSON report 命令能输出完整 report。
- 生成文件不包含 secret，也不包含平台 provider 配置。
- Workflow 声明定时建议时，structure 能返回 `schedulePresets`，宿主导入后不会自动启用，参数和入口都能通过当前项目校验。

- 可分享配置使用 configuration.json v2 的 sharing（publish/includeValue/editable）与 JSON Pointer paths。默认不携带个人值，默认值也必须过滤。通过 Studio Control 查询权限、管理在线 publication.save 草稿，不能用导入、父对象替换或自定义字段绕过锁定；完整备份与分享模板分开。

## 隔离检查与精确版本

测试数据库使用本机 Docker PostgreSQL 与本机 Server，分配专用资源、账号、项目和入口。不得复用宿主实际资源或删除其数据。通过 --entry 选择运行入口；会话使用独立 conversationId/sessionKey。安装依赖时查询所选通道并固定可用的精确版本。

## 独立项目依赖

同项目入口直接用 `entries.bot()`、`entries.workflow()` 或 `entries.kanban()`。只有目标属于独立项目时，才在调用方根 `steamharness.json` 写 `imports`，在提供方根清单写 `exports`。按 `references/steamharness-api.md` 的「独立项目依赖」声明最少动作，不写本机路径、凭据或授权。

Bot 和 Workflow 的 `entries` 来自 `context.entries`，看板来自 `window.steamHarnessKanban.entries`。用 `entries.project(alias)` 选择依赖。`list()` 只反映调用方声明。`PROJECT_DEPENDENCY_UNBOUND` 表示宿主未绑定，不能改调同名本地入口，也不能声称已经执行。

不要默认申请 `readAllHistory`。`read` 只读当前绑定创建的历史。需要读取其他本地历史时，双方还须声明 `readAllHistory`，由用户在 Studio 按入口单独授权。IM 托管会话始终排除。不代用户审批，不通过更换记录 ID 重试被拒绝的访问。

## 多 Bot 聚合工作台

在本地 Studio 或 CLI Web 中，用 `window.steamHarnessKanban.entries.list()` 发现入口。`const bot = window.steamHarnessKanban.entries.bot(entryId)` 选择 Bot。`bot.ask(text)` 等待一次回复，`const client = await bot.open({ conversationId })` 连接会话。保留 `client.send(text)` 的回执，后续用 `bot.reconnect(receipt)` 重连，不重复发送。

用 `client.mount(container, { mode: "conversation" })` 复用原生聊天，`workspace` 模式还显示会话列表。纯 API 模式不需要挂载。用 `client.subscribe()` 订阅状态，按 `requestId` 匹配回复。离开页面时调用 `client.dispose()`。审批和敏感输入交给原生界面，steamharness 助手资源卡片和 Server 静态预览保持只读。

看板用 `window.steamHarnessKanban.entries.workflow(entryId)` 获取同项目 Workflow。短操作用 `call(operation, params)`，持久任务用 `start(operation, params)`，参数按声明的字段名传对象。用 `mount(container, { mode: "workspace" })` 嵌入原生工作区，或传 `{ mode: "run", runId: run.id }` 展示一次运行。刷新后用 `open(runId)` 重新连接。确认请求只能由用户在原生界面处理。

看板调用同项目看板用 `window.steamHarnessKanban.entries.kanban(entryId)`。业务方法在目标入口声明 `businessMethods`，用 `call(method, params)` 调用，不依赖页面。页面方法先用 `instances()` 让用户指定实例，再用 `invoke(selected, method, args)`；嵌入时用 `const view = await board.mount(container, { signal })` 和 `view.invoke()`，卸载时 `await view.dispose()`。禁止隐藏开页、循环嵌入和自动重试写操作。

在本地 CLI Web 或 Studio 中，Bot 和 Workflow 调用同项目看板用 `const board = context.entries.kanban(entryId)`。`board.call()` 不依赖页面，业务方法不能映射回调用方 Workflow。`await context.ui.present(board)` 在当前回复或运行结果里展示卡片，只读预览不提供页面控制。

让用户从 `board.instances()` 里选定页面，再调用 `board.invoke(selected, method, args)`。没有页面时返回空列表，遇到 `KANBAN_METHOD_INSTANCE_UNAVAILABLE` 请用户重新选择，不猜测首个实例。Bot 在 `createTools` 中用 `board.tools()` 显式绑定已声明工具，模型不能修改实例标识。

Kanban 的 Bot 嵌入可在 `open()` 时设置 `submit`。Workflow 通过 `context.entries.bot(id)` 使用 Bot 的原生控制器和持久队列。业务身份从可信 `context.entries.caller` 与会话关联推导，不接受 sender 参数。`accepted` 和 `queued` 只表示已接收，按回执查询结果。需要重开后显式恢复时声明 `recovery: { enabled: true, startup: "manual" }`。详细接口与隔离要求见 API 参考。

## 项目发行

使用 `steamharness release .` 生成 `dist/steamharness/release/project/`；通过根清单 `release.entries`、`entryOverrides`、`build`、`files` 和 `externals` 控制发行内容。裁剪能力时拆分模块依赖并使用发行专用入口；配置 profile 白名单不能代替代码裁剪。发行包保留明文项目、入口摘要和配置定义；`structure.json` v2 使用 `brotli-base64` 编码内部结构，宿主统一解码且不回退旧格式，其余 JSON 单行压缩。文件清单验证覆盖压缩后的内容，排除源码、source map、凭据及运行数据。`run/json/web --release` 使用固定构建快照；发行与开发运行数据在宿主/用户目录分开保存。上传 `--mode auto|source|release`，auto 检测发行结果并自动重建，不得失败后回退上传源码。Studio 源码项目只展示本地版本，发行安装启用升级检查且固定 Steam 模式。

`folderSelection` is an opt-in Bot conversation setting for choosing the execution working folder before the first message.
