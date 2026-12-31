# steamharness API 参考

## 源码约定

workflow 源码是自包含业务代码。本地宿主和 CLI 把 runtime API 作为名为 `steamharness` 的全局命名空间注入；Server 只保存源码与数据。

不要在 workflow 源码中从 `"steamharness"` 导入 runtime API。Workflow、Conversation 和 Kanban 的 `package.json` 都必须在 `devDependencies` 中精确记录 `steamharness` 与 `@steamharness/cli` 版本；Core 用于宿主兼容判断，CLI 独立发版并提供外层 `steamharness` 命令。

## 用户设置与权限继承

项目用 `steamharness.getUserSettings(): UserSettings` 读取当前执行的只读快照，形状为 `{ readonly agent: { readonly permissionPolicy: AgentPermissionPolicy; readonly models?: readonly Readonly<UserAgentModel>[] } }`。`AgentPermissionPolicy` 仍只有 `"read-only" | "workspace" | "auto"`。宿主从 SDK 导入 `withUserSettings<T>(settings: UserSettings, run: () => T): T` 注入执行上下文，或用 `parseUserSettings(value: unknown): UserSettings` 校验并复制冻结输入；这两个宿主 API 不注入项目命名空间。非法值（包括用户设置中的 `inherit`）直接抛 `TypeError`，并发上下文互不覆盖；无宿主时 `getUserSettings()` 返回 `auto`。

Agent 输入、运行时／节点选项和项目权限参数使用 `AgentPermissionPolicySetting = AgentPermissionPolicy | "inherit"`。本轮输入优先于开发者默认；两处都不填仍默认 `workspace`。只有选中的值为 `inherit` 才读取用户设置，无宿主时回退 `auto`。参数与会话保存原始 `inherit`，在实际执行时解析；工具筛选、路径范围和运行时初始化必须使用同一个具体权限值。

Studio 在用户级 `studio.agent.permissionPolicy` 保存设置，默认 `auto`，工作区配置不能覆盖。内置 steamharness 助手使用 `userSetting: { key: "agent.permissionPolicy", mode: "fixed" }`，直接显示具体权限并跳转设置，不显示额外继承选项；固定绑定忽略已保存覆盖值；编码工具、提示词与 Studio Control 使用同一快照。当前及后台、子任务不随设置变化；持久会话在任务全部结束、空闲后重挂载原数据库，再处理等待新设置的输入。恢复保留启动快照、历史、队列与请求身份。CLI Web 承接宿主注入与能力握手更新，独立 CLI 本期不保存此偏好。

## 版本兼容与宿主门禁

精确依赖与运行兼容是两个不同约束：

- 保留 Studio 模板为 `steamharness` 和 `@steamharness/cli` 写入的依赖。使用项目内运行时归档时，保留模板生成的 `file:` 引用和对应归档，不要替换成仓库外的路径。使用 npm 版本时分别指定精确版本，不能用 `^0.2.7`、`0.2.x` 或 `workspace:*`。
- Core 运行门禁只比较宿主与项目的 `major.minor`。`0.2.0`、`0.2.99`、`0.2.4-20260826001` 和 `0.2.4-beta.1` 都属于 `0.2.x`；宿主 patch 无论较新或较旧都可直接运行，不比较 patch、日期或预发布顺序。`0.1.x`、`0.2.x` 和 `1.2.x` 不兼容。
- patch 版本因此不得引入需要新兼容线的破坏性 Core API；此类 API 变化必须提升 minor。遇到 major/minor 不匹配时，保留项目精确声明并升级本地宿主或 CLI，不要把项目依赖改成 range 绕过门禁。
- Desktop 精确绑定 Core/CLI，并在本地运行、恢复、参数解析和结构检查前校验项目 Core。CLI 同时校验实际 Core、CLI 自身的精确 Core 绑定和项目 Core，peer 只覆盖绑定 Core 的同一 minor。Server 只校验静态元数据，不加载或执行项目。
- 内置项目发布索引还必须声明精确 `components.core` 与 `components.cli`。Desktop 只选择最低 Desktop 版本已满足且两个组件分别处于宿主同 `major.minor` 兼容线的发布；下载包的精确 Core/CLI 依赖必须与索引逐字一致。

## 项目名称与展示声明

项目展示信息在 `steamharness.json` 声明。根 `name` 是必填默认名称；中英文名称、手工声明和展示平台放在 `steamharness.json.projectInfo`：

`steamharness.json`

```json
{
  "name": "Default Name",
  "projectInfo": {
    "localizedNames": {
      "zh-CN": "中文名称",
      "en": "English Name"
    },
    "declarations": [
      "multilingual",
      "multiplatform"
    ],
    "platformSupport": {
      "mode": "specific",
      "platforms": [
        "macos",
        "windows",
        "web"
      ]
    }
  }
}
```

名称显示优先使用当前界面 locale 的名称，再回退根 `name`；搜索覆盖默认名称及所有本地化名称。`declarations` 是不验证真实功能的手工展示标签，当前注册 `multilingual` 与 `multiplatform`。`platformSupport` 只描述展示平台：平台无关使用 `{ "mode": "agnostic" }`；`specific` 至少包含一个平台，当前注册 `macos`、`windows` 与 `web`。符合小写 ID 格式的未来语言、声明和平台值必须原样保留。


## 聚合项目声明与交付

steamharness 助手新建项目时，先从 `workflow-studio_studio_state` 的 `projectCreation.templates` 选最小模板，再调用 `workflow-studio_create_local_project({ templateId, name, parentDirectory? })`。省略父目录时由 Studio 创建 `~/Documents/steamharness-projects/<name>`，不要拼接 steamharness 助手自己的工作目录。已存在的目标不会被覆盖。

创建只生成本地源码。后续操作使用返回的 `projectDir` 绝对路径和 `projectId`，按模板保留 Core、CLI 依赖与运行时归档。多入口项目先建主入口，再扩展同一项目。使用 `get_entries` 复核入口，预览不要求导入。用户明确要求导入时再调用 `import_local_project`。控制连接失效时不要通过读写账号数据库、猜测账号或复制到私有目录来替代这些操作。

根 `steamharness.json.id` 是聚合项目的发行 UUID，本地运行可省略或暂用非 UUID 值。Studio、CLI Web 和本地运行不会检查云端登记或因 Server/AI 服务离线而阻止启动；无有效 UUID 时按规范项目目录生成稳定的内部存储身份，不写回清单。发行构建必须校验源码中的 UUID。类型属于入口，可注册多个同类型入口；entryId 唯一且与 Workflow 内部 entrypointId 分别传递。注册路径必须位于聚合目录内，禁止绝对路径、上级路径、符号链接越界、node_modules 和 .git。Workflow/Conversation 各模块导出自己的 executor，类型必须与注册匹配；静态分析仅遍历该模块的相对导入图。

`steamharness.json`

```json
{
  "id": "d9232d44-28ca-48e9-a89a-157ee143bcdc",
  "name": "Example",
  "defaultEntry": "chat",
  "entries": [
    {
      "entryId": "chat",
      "root": "agent"
    },
    {
      "entryId": "jobs",
      "root": "jobs"
    },
    {
      "entryId": "board",
      "root": "board"
    }
  ],
  "version": "1.0.0"
}
```

`agent/steamharness.json`

```json
{
  "type": "bot",
  "name": "Chat",
  "entry": "index.ts"
}
```

`jobs/steamharness.json`

```json
{
  "type": "workflow",
  "name": "Jobs",
  "entry": "index.ts"
}
```

`board/steamharness.json`

```json
{
  "type": "kanban",
  "name": "Board",
  "entry": "dist/steamharness/build/main/index.html"
}
```

每个入口可指定相对其 root 的 configuration JSON 和 schedulePresets。会话、草稿、工具权限、运行记录、定时计划、配置方案及快照按 projectId + entryId 隔离。配置修改在下一次执行生效。

`context.entries.list()` 列出注册入口。Bot 和 Workflow 使用 `const jobs = context.entries.workflow("jobs")`，`await jobs.operations()` 列操作。独立 Core、CLI 和 MCP 中的 Workflow 可用 `await jobs.call("refresh", { limit: 10 })`，不创建原生运行记录。使用 `runProject()` 复用当前上下文内的定义。禁止自调用和循环调用，嵌套调用上限 16。

本地 CLI Web 或 Studio 中的 Bot 和 Workflow 调用同项目 Workflow 使用 `const jobs = context.entries.workflow("jobs")`，不要拼接 CLI 参数。`await jobs.call("estimate", { count: 3 })` 不写运行历史。用 `const run = await jobs.start("generate", { count: 3 }, { requestId, title })` 启动持久任务，保存 `run.id`。使用 `await context.ui.present(run)` 直接在当前回复展示运行状态和输出。Bot 的结果或回执引用具体请求，追问不会改写旧预览。工具声明 `present:true` 同样默认展开。传 `{preview:false}` 初始折叠。纯后台调用省略展示。需要操作时让用户点击标题在右侧打开。用 `jobs.list()` 列出运行，`jobs.open(runId)` 重连。用 `run.snapshot()`、`run.subscribe(listener)`、`run.page()`、`run.timeline()` 读取状态和结果。`await run.wait({ signal })` 在完成或需要用户确认时返回；`waiting_for_input` 时让用户点击卡片进入原生界面，不能代审。取消等待或 `run.dispose()` 不停止任务；用户要求停止时才用 `run.stop()`。

模型工具先在 Bot 顶层 `tools` 声明同名权限，再在 `createTools` 中返回 `jobs.tools({ estimate_report: { call: "estimate" }, generate_report: { start: "generate", present: true, titleFrom: "topic" } })`。`titleFrom` 只能指定目标已声明的字符串字段。启动回执不代表任务成功。写操作超时先查询历史，不自动重放。

一个聚合是一个上传、版本和 Store 安装单元。打包包含所有注册代码、配置、依赖清单和 Kanban 静态产物。普通 npm dependencies 保持包管理行为。Server 只处理静态元数据和文件，不加载执行项目代码。

## 项目卡片（steamharness.json.projectCard）

清单允许省略头像，但生成新项目时默认设置项目和入口的 `projectCard`。按用途选择图标和配色，避免照搬脚手架或示例。下面是文档整理项目的头像片段：

`steamharness.json`

```json
{
  "projectCard": {
    "icon": "file-text",
    "iconColor": "#ffffff",
    "iconBackgroundColor": "#1d4ed8"
  }
}
```

- `icon` 必须是注册的图标名：`workflow`、`message-circle`、`bot`、`sparkles`、`code`、`git-branch`、`boxes`、`zap`、`database`、`file-text`、`cpu`、`brain`。
- `iconColor` 和 `iconBackgroundColor` 使用 `#RRGGBB`，前景和背景的对比度建议至少为 4.5:1。仅在用户指定自定义图片时填 `iconUrl`，只接受 `http://` 或 `https://`。不要写 `kind`。
- 入口不会继承项目头像。`root: "."` 的入口在 `entries[]` 内声明头像；子目录入口写入自己的 `steamharness.json`，父清单只登记 `entryId` 和 `root`。
- 单入口项目把同一份头像同时写入根和唯一入口。多入口项目在工作台并排显示项目图标和入口图标，尽量按职责选用不同的图形。例如，项目用 `boxes`，查询数据的 Workflow 用 `database`，生成报告的 Workflow 用 `file-text`。不要只换底色。
- 交付前回读根清单和登记的入口声明，检查头像字段、图标名和颜色。用户另有要求时按其要求处理；不要顺手替换已有项目的自定义头像。

## Workflow 定时建议

Workflow 可以在 package 中声明建议计划；Conversation 和 Kanban 声明该字段会被 Structure 拒绝：

`steamharness.json`

```json
{
  "schedulePresets": [
    {
      "id": "business-hours",
      "title": "工作时段同步",
      "entrypointId": "sync",
      "timezone": "Asia/Shanghai",
      "trigger": {
        "kind": "window-interval",
        "weekdays": [
          1,
          2,
          3,
          4,
          5
        ],
        "windows": [
          {
            "start": "09:30",
            "end": "17:30"
          }
        ],
        "intervalMinutes": 5
      },
      "paramValues": {
        "scope": "active"
      }
    }
  ]
}
```

`id` 唯一且匹配 `[a-z][a-z0-9_-]{0,63}`，`entrypointId` 必须命中 executor 的静态入口。时区使用 IANA 名称；触发可使用不重叠且包含端点的 `window-interval`，或 `{ "kind": "cron", "expression": "五字段 Cron" }`。`paramValues` 必须是 JSON 对象并符合入口静态参数。

字段上限与格式：

- `schedulePresets` 最多 20 项；每项可带可选 `description`（≤500 字符）；`title` ≤100 字符。
- `window-interval` 每天最多 12 个窗口；`intervalMinutes` ≤1440；窗口必须互不重叠且包含端点。
- `weekdays` 取值 1–7，`1` 表示周一、`7` 表示周日，会自动去重排序。
- 每项只允许 `id`、`title`、`description`、`entrypointId`、`timezone`、`trigger`、`paramValues`；未知字段会直接报错，不要塞入自定义键。

Structure 将预设返回给宿主，但导入、打开或发布项目都不会自动创建计划；用户必须确认。计划不处理日期占位模板，动态日期由 Workflow 自行读取业务时区时间。

## Kanban 静态入口

新建看板 UI 默认用 React、Vite 和 shadcn/ui，用户可指定其它技术栈。初始化后运行一次性构建，将 `entry` 指向实际生成的 HTML。已存在的看板沿用当前构建工具。

在 entries 注册 type: "kanban"，root 指向代码目录，entry 指向已构建 HTML 产物（例如 dist/steamharness/build/main/index.html）。不生成 executor。宿主只消费产物，不安装依赖、执行构建脚本或连接 dev server。HTML/CSS/JS、图片和字体使用产物内相对路径。页面位于 allow-scripts sandbox 和离线 CSP，不能访问 Node、父页面 DOM、公网或顶层导航。

`window.steamHarnessKanban.getConfiguration()` 读取当前命名配置；监听 `steamharness:kanban-configuration-change`。`getPresentation()` 返回 full/card 展示，监听 `steamharness:kanban-presentation-change`。无参数时使用全幅布局，在手机、平板、低高度卡片中保留页面状态。

页面可以读取当前配置并响应配置切换。构建时确认入口 HTML 和相对静态资源位于同一产物目录。Workflow/Bot 生成器先检查全部目标文件冲突，再写入；数字开头的名称转换为合法 TypeScript 标识符，多行提示词转义为字符串字面量。

页面方法通过 `window.steamHarnessKanban.methods.register({name,description,inputSchema,readOnly?}, handler)` 注册（准确参数见公开类型）。资源卡片与方法调用必须带 projectId、entryId；先发现实例再使用 instanceId、configurationId、method、args 调用。不同入口和同一入口不同实例互不控制。相对缩放、平移和写入超时后先查询状态，不自动重试。

项目托管文件使用 CLI `workspace file-upload/file-download`；配置附件使用配置所属项目、入口与版本的权限读取。普通项目文件下载成功不能证明配置附件可用。迁移文件时按页面实际读取路径核对字节，再检查页面就绪状态；大文件超时先诊断传输与存储。

上传由根 .steamharnessignore 选择文件，不使用 .gitignore；不能排除注册模块、配置或静态产物。发行包不携带凭据、历史或用户配置。

## 必需本地类型

在 `interface.ts` 或等价本地文件中保留这些最小类型：

```ts
export interface RunPayload {
  errCode: number;
  errMessage: string;
}

export type OutputContentType = "markdown" | "text" | "json" | "audio" | "video";

export interface OutputDisplay {
  type: "ring";
  placement?: "inline" | "composer-right";
}

export interface RingContent {
  value: number;
  total?: number;
  unit?: string;
}

export interface OutputItem {
  id: string;
  title: string;
  content: unknown;
  icon?: string;
  iconPreset?: "info" | "success" | "warning" | "error" | "note" | "code" | "list" | "quote" | "none";
  contentType?: OutputContentType;
  display?: OutputDisplay;
  collapsed?: boolean;
  metadata?: Record<string, unknown>;
}

export interface RunOutputPayload extends RunPayload {
  items: OutputItem[];
}

export interface TimerPayload extends RunPayload {
  timerId: string;
  title: string;
  startedAt: string;
  metadata?: Record<string, unknown>;
}

export interface TimerRecord extends TimerPayload {
  status: "running" | "success" | "failed" | "cleared";
  endedAt?: string;
  durationMs?: number;
  message?: string;
}

export interface ExecutorResult<Output extends RunPayload> {
  ok: boolean;
  data?: Output;
  error?: unknown;
}
```

所有节点 payload 类型都必须包含 `RunPayload`。成功输出统一使用：

```ts
errCode: 0,
errMessage: "",
items: [],
```

用户可见输出使用 `RunOutputPayload.items`，不要使用顶层 `content` 聚合。每个 item 可以渲染为 `markdown`、`text`、`json`、`audio` 或 `video`。对象和数组内容应保持原始 JSON 值。`audio` 的 `content` 设置为 `{ src, mimeType, name, size, durationMs?, format? }`；`src` 可以是安全的 `data:audio/...;base64,...` URL 或 `http(s)` URL。`video` 的 `content` 约定为 `{ src, mimeType: "video/mp4", name: "output.mp4", durationMs?, format?: "mp4" }`；`src` 同样只接受安全的 `data:video/...;base64,...` 或 `http(s)` URL，宿主使用原生 `<video controls preload="metadata" playsInline>` 渲染，不安全的协议会被丢弃而不是报错。只有确实产出视频文件时才使用 `video` item；不要把视频地址写成 Markdown 链接或 base64 塞进 `text`/`json`。

用户可见答案默认使用流式输出，尤其是 LLM、agent、API workflow，否则用户必须等待完整 run 结束。使用 `steamharness.createOutputNode({ async *stream, format })`，并用 `steamharness.runStreamNode(...)` 执行；非流式 `steamharness.runNode(...)` 只保留给小型内部转换或瞬时输出。可见文本流完后，finalizer 仍可写入业务表、conversation message 和 token usage。

数值辅助输出可声明 `display: { type: "ring", placement: "composer-right" }`，`content` 为 `{ value, total?, unit? }`：`value` 必须是非负有限数，`total` 若提供必须大于零。Conversation 按稳定 item id 保留最近值并固定在输入栏右侧，不在正文重复展示；缺省或 `placement: "inline"` 时在输出列表中展示。圆环只显示比例，hover/focus 的浅色提示框显示标题、百分比和精确数值。Core Agent 的上下文用量使用这一标准输出项；不要在项目或宿主里另写 context 字段读取和专用展示逻辑。默认 Markdown/text 主回答继续直接平铺。

输出 item 的展示边界必须明确：

- LLM/AI/agent 的正文、最终答案、解释文字、普通状态文案默认直接 `yield "文本"`。runtime 会自动创建 inline `Output` Markdown item。
- 如果正文必须手动创建 item 以稳定 live/final 合并 id，该 item 也必须保持 inline 条件：`title: "Output"`、`contentType: "markdown"` 或 `"text"`、`collapsed` 不是 `true`、没有 `metadata`、没有 `icon`、没有 `iconPreset`。
- 手动创建正文 item 时，正文段不能跨过工具调用继续 patch 同一个 item。遇到工具调用前先结束当前 inline `Output` 段，工具调用输出 detail item 后，后续 AI 正文重新创建新的 inline `Output` item。最终 `items` 必须按事件顺序交错呈现为 `正文段 -> 工具 detail -> 正文段`，不能把全部工具调用挤到最终答案下面。
- 不要给正文 item 添加 `metadata.kind = "answer"`、`iconPreset` 或自定义 icon。shared UI 会把带 `metadata` 或 icon 的 item 当成 detail/block，而不是普通正文。
- `steamharness.createOutputItemChunk(...)` 主要用于工具调用、trace、调试 JSON、日志、音频/文件描述等结构化辅助项。工具项应带 `metadata.status: "running" | "success" | "failed"`，并 patch 同一个 item id，展示进行中到完成的状态变化。
- `steamharness.createDetailsOutputNode(...)` 或 `collapsed: true` 只用于确实需要折叠的辅助详情；不要用于 AI 正文、最终答案或用户要求直接展示的内容。

## Workflow 与 Executor

```ts
import type { Input, OutputPayload } from "./interface";

export const exampleProject = steamharness.defineProject<Input, OutputPayload>({
  name: "example",
  async run(input, context) {
    const result = await steamharness.runStreamNode(outputNode, input, context);
    return requireOutput(result.output);
  },
});

export const executor = steamharness.defineExecutor<Input, OutputPayload>({
  projectType: "workflow",
  defaultEntrypoint: "main",
  entrypoints: [
    steamharness.defineEntrypoint<Input, OutputPayload>({
      id: "main",
      title: "完整流程",
      workflow: exampleProject,
      tools: [
        {
          name: "search",
          label: "Search",
          description: "调用搜索服务。",
          enabled: true,
          autoApprove: false,
        },
      ],
      params: [
        {
          name: "input",
          flag: "--input",
          type: "positional",
          required: false,
          description: "Input text.",
        },
      ],
      createInput({ args }) {
        return args.join(" ");
      },
    }),
  ],
});

export { exampleProject as workflow };
export default exampleProject;
```

- `steamharness.defineProject<Input, Output>()` 定义业务 workflow：**只接收一个对象字面量** `{ name, async run(input, context) {...} }`，没有 `(name, runFn)` 形式的重载。返回值原样就是 workflow 对象，宿主按 `typeof value.name === "string" && typeof value.run === "function"` 识别它——少写 `name`、或按别的签名调用，都会在运行时报「must declare workflow and createInput on its executor」。`interface.ts` 里的本地类型只是声明，不会改变运行时的实际形状。
- `steamharness.defineExecutor<Input, Output>()` 定义项目运行模式；Workflow 使用 `steamharness.defineEntrypoint<Input, Output>()` 定义一个或多个独立运行入口。
- `projectType` 是 executor 运行模式的唯一真相源，必填且只接受 `"workflow"` 或 `"conversation"`。Workflow executor 不得声明 `conversation`；Conversation executor 自动启用 conversation context，禁止使用已移除的 `conversation.enabled`。
- `steamharness.defineExecutor(...)` 必须接收内联对象字面量，并把返回值作为模块 executor 导出。Workflow 的 `defaultEntrypoint` 必须是命中入口 ID 的静态字符串，`entrypoints` 必须是非空静态数组且每项直接调用 `steamharness.defineEntrypoint({...})`。入口 ID 匹配 `/^[a-z][a-z0-9_-]{0,63}$/`，项目内唯一；标题必填，描述可选。每个入口的 `workflow` 必须引用项目源码中由 `steamharness.defineProject(...)` 定义的标识符；跨文件可通过项目内相对路径使用命名、别名或 default import，不能传入外部包值或动态构造值。旧的 Workflow 顶层 `workflow/params/createInput/...` 已移除。Conversation 保持单入口顶层配置且不接受 entrypoint。
- `steamharness.getConfig(name)` 为 CLI 和本地宿主 读取运行时配置。
- `steamharness.getRuntimePlatform()` 返回 `"cli"` 或 `"desktop"`；`steamharness.isCli()` 与 `steamharness.isDesktop()` 是便捷判断函数。
- `steamharness.getRuntimeLocale()` 返回 `"zh-CN"` 或 `"en"`，用于已明确要求国际化的 Workflow 或 Bot 项目按宿主语言生成用户可见输出；未注入时回退 `"zh-CN"`。
- `steamharness.createUserInputNode(...)` 创建可持久化的人工输入暂停。它的表单 `params` 应遵循所选 entrypoint（Conversation 则为 executor）的 params，且每个返回 payload 必须包含 `errCode` 和 `errMessage`。
- `steamharness.createToolApprovalGate()` 创建工具审批包装器。它依赖所选 entrypoint（Conversation 则为 executor）的 `tools` 注册工具元数据，并复用 user-input 机制暂停和恢复；未自动批准的工具只在 plan 模式的 agent 回合停下来问，build 回合直接执行。
- 静态结构 report 会在 `definitions.apiCalls` 中列出识别到的 `steamharness.*` 调用。执行序列只记录 `run()` 内由 `steamharness.runNode`、`steamharness.runStreamNode`、`steamharness.runIf`、`steamharness.runFor` 或 `steamharness.runWhile` node hooks 支撑的调用。
- `context.files.createFile({ name, mimeType, buffer, kind })` 默认把生成文件写入宿主管理的本地目录。
- Workflow entrypoint 上的 `tokenUsage: { enabled: true, display?: boolean }` 会为该入口启用 token usage 收集；Conversation 仍在 executor 上配置。
- Workflow entrypoint 上的 `tools: ToolPermissionDefinition[]` 会启用该入口的工具策略元数据；Conversation 仍在 executor 上配置。每项包含 `name`、可选 `label/description`、`enabled` 默认值和 `autoApprove` 默认值。
- `params` 描述结构化 Desktop、server、external input。
- `createInput({ args, paramValues, config, projectName, projectDir, entrypointId, entrypointTitle, abortSignal, hostInput, conversationId, toolPermissionPolicies })` 把 argv 或宿主结构化输入转成 workflow input。`paramValues` 是宿主按入口静态参数解析出的结构化值；`hostInput` 是宿主注入的请求级输入（普通运行缺省 `undefined`），不进入通用 run metadata；`conversationId`、`toolPermissionPolicies` 只在宿主提供时出现。
- 把 `workflow` 作为别名导出，既保持现有平台发现稳定，又避免定义遮蔽全局命名空间的本地常量。
- 入口的可选 `requiredProviders: ExecutorProviderName[]` 声明该入口运行需要的 provider，当前内置名称只有 `"llm"`；Conversation executor 同样支持。它是 Workflow 顶层被移除的 legacy key，只能写在入口上。
- 入口的可选 `createContext({ ...ExecutorContext })` 返回 `Partial<RunContext>`，用于为该入口增补 `providers`、`metadata` 和 hooks。`storage`、`conversation`、`files` 的注入与作用域由 runtime 负责，返回对象里不要试图替换它们。

### 入口分区（group）

多入口项目可以在入口对象上声明可选分区，把同一业务域的入口折叠成 Desktop Run 区和 CLI Web 里的一个分区：

```ts
interface EntrypointGroupDefinition {
  id: string;
  title: string;
  order?: number;
}

steamharness.defineEntrypoint<Input, Output>({
  id: "media-export",
  title: "媒体导出",
  group: { id: "media", title: "媒体处理", order: 10 },
  workflow: mediaExportProject,
  params: [],
  createInput() {
    return { errCode: 0, errMessage: "" };
  },
});
```

- `group` 是可选的展示元数据，不表达父子执行关系，也不改变入口的扁平运行目录。用户直接运行任一入口时只创建该入口的 run，不会先运行默认入口或同分区其它入口。需要在一个 run 内组合多个业务流程时继续用 `steamharness.runProject(...)`，不要把业务层级编码进 `group.id` 或入口 ID。
- `group` 必须是**静态内联对象字面量**，并且只包含 `id`、`title` 和可选 `order` 三个属性；`group` 为 `null`、数组、非对象、或来自变量/函数调用时，`steamharness structure` 直接报 violation。
- `id` 和 `title` 必须是非空静态字符串字面量；`order` 一旦被声明就必须是非负整数——包括显式写 `order: undefined` 也会失败。省略 `order` 与写上 `order` 是两种不同声明。
- **同一个 `group.id` 在所有入口上的 `title` 和 `order` 必须逐字一致**（含“有 order”与“无 order”的差异）：`steamharness.defineExecutor(...)` 在加载时校验，`steamharness structure` 在静态分析时校验，不一致会分别抛出 `input_validation` 和 violation。
- Desktop 与 CLI Web 只在至少一个入口声明了 `group` 时才启用分区层；显式 `order` 按升序排列，同值按源码首次出现顺序，未声明 `order` 的分区排在其后，未分组的入口归入本地化“未分组”分区并按第一个未分组入口的位置参与排序。分区展开状态按 `projectId + resolved target` 使用版本化键持久化，不在项目源码里配置。
- 本地 CLI、MCP 和 OpenAI 接口 只按 `entrypoint.id` 执行，忽略分区；`group` 不影响 `defaultEntrypoint`、调度预设或参数解析。
- 只有确实需要按业务域折叠多个入口时才声明 `group`；单入口项目或不需要分组的多入口项目保持不声明，界面会自动保持扁平列表。

## 错误与暂停语义（HarnessError）

运行时把失败归类为类型化错误。项目源码抛出的普通 `Error` 会被包成 `project_execution`，宿主只能看到泛化原因；需要宿主、Desktop 或 Server 识别具体失败种类（尤其是暂停与取消）时，必须显式抛出 `steamharness.HarnessError`：

```ts
throw new steamharness.HarnessError({
  type: "input_validation",
  message: "行情代码必须是大写字母加数字。",
  nodeName: "load-quotes",
  metadata: { symbol },
});
```

`ErrorOptions` 为 `{ type, message, nodeName?, cause?, metadata? }`；`cause` 会被脱敏成 `{ name, message, statusCode?, url?, isRetryable?, responseBody?, cause?, validation? }` 并进入 report，`metadata` 只放可公开的结构化信息。

| `type` | 触发与宿主语义 |
| --- | --- |
| `input_validation` | 输入、参数或项目配置不合法。宿主直接展示原因，不会重试。 |
| `user_input_required` | 节点正在等待人工输入。宿主进入等待状态，提交答案后用同一个 `runId` 恢复；由 `steamharness.createUserInputNode(...)` 与工具审批产生。 |
| `execution_aborted` | 用户取消或 `abortSignal` 生效。宿主停止 run，不当作故障重试。 |
| `tool_permission_denied` | 工具被策略拒绝或未启用。 |
| `node_execution` | 单个节点执行失败，例如 `runIf` 没有任何分支命中且未声明 `else`、循环超过 `maxIterations`。 |
| `provider_call` | 模型或 provider 调用失败，例如 provider 无法解析（`getLLMProvider` 找不到任何来源）、绑定的 provider/model 不存在。 |
| `project_execution` | workflow 级失败，例如 `runProject` 嵌套过深、计时器未启动或重复结束。 |
| `stream_interrupted` | 流式输出在完成前中断。 |

- `steamharness.runNode(...)` 会把 `user_input_required` 和 `execution_aborted` 原样向上抛出并保持等待/取消状态；不要把这两个错误吞掉、包装、转成成功返回值，否则宿主无法恢复同一个 run。
- 不要用字符串或自定义 `errCode` 表达暂停与取消语义；只有 `HarnessError.type` 会被宿主识别。
- `steamharness.HarnessError` 可以从项目源码构造，但在节点内部捕获后重新抛出时，保留原始 `type`，必要时用 `metadata` 补充上下文。

## 业务计时器

当业务阶段需要在 本地桌面与 本地运行回放 中显示为计时卡片时，使用 `steamharness.createTimerNode(...)`。该节点启动可序列化的 `TimerPayload`；`steamharness.endTimer(...)` 会把它标记为 `success` 或 `failed`，并把 `endedAt` / `durationMs` 写入 runtime events 和最终 report。

```ts
const timerNode = steamharness.createTimerNode({
  title: "外部接口调用",
});

const timer = await steamharness.runNode(timerNode, {
  timerId: "api-call",
  metadata: { provider: "example" },
}, context);

try {
  const result = await callApi(input);
  await steamharness.endTimer(timer, context, { message: "接口完成" });
  return result;
} catch (error) {
  await steamharness.endTimer(timer, context, {
    status: "failed",
    message: error instanceof Error ? error.message : "接口失败",
  });
  throw error;
}
```

必须 `await` `steamharness.endTimer(timer, context, { status?, message?, metadata? })`：`timer` 可以是 `steamharness.createTimerNode` 返回的 payload，也可以是 `timerId` 字符串；结束一个未启动的计时器、或重复结束同一个计时器，都会抛 `project_execution`。如果 workflow 业务代码在计时器仍为 `running` 时返回或中止，runtime cleanup 会在终端 report 前把它标记为 `cleared`，避免 UI 保留过期 running 卡片。

`tokenUsage.enabled` 为 false 或省略时，`context.tokenUsage.report(...)` 是安全 no-op，生成的 workflow 不应添加自己的 fallback storage。启用后，runtime report 包含 `tokenUsage.run`；只有 `display` 为 true 时，本地宿主或 CLI Web 才显示 compact badge。手动上报字段包括 `inputTokens`、`outputTokens`、`totalTokens`、`reasoningTokens`、`cachedInputTokens` 和 `cacheCreationTokens`；本地宿主 badge 可见文本只显示总量，hover/focus 明细分别展示 Input、Output、Reasoning、Cache read、Cache write 和 Calls。

需要在自己的逻辑里读取本次 run 的用量时用 `context.tokenUsage.getRunUsage()`，它返回本 run 的聚合值（含调用次数），未启用或没有调用时返回空聚合；不要在 workflow 内自行累计 KV。

Conversation workflow 在 executor 上启用 conversation state：

```ts
export const executor = steamharness.defineExecutor<Input, OutputPayload>({
  projectType: "bot",
  workflow: conversationProject,
  conversation: {
    attachments: {
      images: true,
      videos: true,
      files: true,
    },
    inputQueue: { enabled: true },
  },
  createInput({ args }) {
    const defaults = steamharness.parseConversationDefaultInputArgs(args);
    return {
      message: defaults.message,
      images: defaults.images,
      videos: defaults.videos,
      files: defaults.files,
    };
  },
});
```

Conversation 始终使用标准主输入框，不提供关闭或自定义主输入配置；附件能力写在 `conversation.attachments`。输入协议不会自动修改 workflow context。生成 conversation workflow 时：

- 主文本固定读取 `--message`
- 图片附件固定读取 `--images`
- 视频附件固定读取 `--videos`
- 普通文件附件固定读取 `--files`
- 不要在 `params` 里声明主文本/主附件字段；只允许 Auxiliary、Quick、Mode、Slash 入口，主输入的四个固定 flags 不得重复声明

`steamharness.parseConversationDefaultInputArgs(args)` 返回 `{ message, images, videos, files }`。`--images` / `--videos` / `--files` 复用同一套 file reference 协议，既支持 managed file JSON refs，也支持本地 path。只有显式声明 `attachments.videos: true` 的项目才使用 `--videos`；未开启视频附件的项目里，用户拖入的视频继续走 `--files`。阶段一里，普通文件附件只需要做到接收、展示、持久化和回放；只有图片默认进入多模态 LLM 输入，视频和普通文件由项目显式适配到模型支持的输入协议，不要自动当作模型内容处理，除非业务逻辑明确需要。

Bot 项目可选接入本地宿主提供的 OpenAI Responses 网关（本地宿主和 CLI Web 在用户选择 OpenAI 兼容模型时注入）：

```ts
conversation: {
  openai: {
    enabled: true,
    outputItemId: "assistant-response",
  },
},
createInput(context) {
  const openai = steamharness.readOpenAIConversationHostInput(context);
  if (openai !== undefined) {
    return {
      messages: openai.messages,
      model: openai.model,
      instructions: openai.instructions,
      settings: openai.settings,
    };
  }
  // 宿主不是 OpenAI Responses 时继续走普通 Desktop/CLI 输入路径。
  const defaults = steamharness.parseConversationDefaultInputArgs(context.args);
  return { message: defaults.message, images: defaults.images, files: defaults.files };
}
```

- `conversation.openai` 必须同时声明 `enabled: true` 和指向最终纯文本答案的稳定 `outputItemId`；框架负责 OpenAI 协议、Key、状态、持久化和传输，项目只负责把宿主输入映射到自己的业务输入。
- `steamharness.readOpenAIConversationHostInput(context)` 只在 `context.hostInput.kind === "openai.responses"` 时返回宿主输入，其它情况返回 `undefined`；形状不合法时抛 `input_validation`。项目必须保留非 OpenAI 的普通输入分支，不要假设宿主一定注入。
- 走 OpenAI Responses 模式时不要再把请求或答案正文追加到普通 workflow conversation、KV、run 审计或自定义日志，否则同一轮对话会出现两份记录。
- `context.hostInput` 是宿主注入的请求级输入，普通 CLI/Desktop 运行缺省 `undefined`，不要把它写进 run metadata 或持久化。

当稳定 conversation id 只能在解析 provider payload 后得到时，`createInput` 可以返回非空 `conversationId` 或 `conversation_id`。显式 CLI 或 API conversation id 仍优先。

```ts
createInput({ args }) {
  const payload = JSON.parse(args[0] ?? "{}") as { issue?: { iid?: number } };
  return {
    payload,
    conversationId: payload.issue?.iid ? `issue:${payload.issue.iid}` : undefined,
  };
}
```

CLI Web 使用本地会话记录回放用户输入和附件，项目的参数与节点输入也只在本地运行详情中排查。Server 不保存或回放项目运行记录。

Chat 状态使用 conversation context：

```ts
const state = await context.conversation.getValue();
await context.conversation.appendMessage({ role: "user", content: input.message });
await context.conversation.setValue("topic", "weather");
await context.conversation.setTitle("Support triage");
```

`context.conversation.getValue()` 替代旧的 `getState()` API。Conversation state 由宿主按项目、入口和会话隔离；本地运行无需登录 Server。

`context.conversation.setTitle(title)` 是可选 UI hint。它会规范化空白、存储 `state.title`，并为 本地宿主或 CLI Web 发出 `conversation_title_updated` runtime event。传入空白标题会清空存储标题。conversation mode 禁用时，`setTitle` 是安全 no-op，不应中断 workflow。

本地 CLI 检查可传入稳定 conversation id：

```bash
steamharness json . --conversation-id demo -- --message hello
```

## 参数

Workflow 的 `params` 必须是 `steamharness.defineEntrypoint({ ... })` 内的静态数组字面量；Conversation 的 `params` 继续位于 `steamharness.defineExecutor({ ... })`。静态结构分析不执行代码。

Workflow 的数组条目是 `ParamDeclaration`，普通主字段可直接声明。Conversation 的数组条目是 `BotParamDeclaration`，只允许 Auxiliary、Quick、Mode 和 Slash；标准主输入框始终展示，不声明普通主字段或保留的 `--message`、`--images`、`--videos`、`--files`。Auxiliary 和 Quick 声明 `{ kind, id, label, fields }`，Quick 还要有 `summary`；Conversation 的单击轮换模式直接声明 `{ kind: "mode", name, flag, options }`，Slash 声明 `{ kind: "slash", name, flag, type, options? }` 并出现在 `/` 菜单中。可重复声明多个入口，工具栏按数组顺序从左到右展示。组内字段是普通参数，不能再设置 `panel` 或嵌套分组。所有字段的 `name`、flag 和 Auxiliary/Quick 的 `id` 必须各自唯一。结构报告把字段展平到 `params`，用 `paramLayout.actions` 记录入口归属和顺序；`createInput({ paramValues })` 仍按字段名读取值。

Conversation 参数示例：

Quick 可声明静态 `icon` Codicon 名称（匹配 `/^[a-z][a-z0-9-]*$/`，省略为 `settings`），例如 AI 用 `sparkle`、权限用 `shield`。CLI Web 入口仅显示图标与 `summary` 当前选择，组名保留在菜单标题、悬停提示和无障碍名称中；空间不足时从右到左收起 Quick 文字，恢复宽度后自动展开。结构报告的 `paramLayout.actions` 保留图标。

```ts
params: [
  {
    kind: "auxiliary", id: "options", label: "选项", fields: [
      { name: "dryRun", flag: "--dry-run", type: "boolean", description: "Preview only." },
      { name: "trace", flag: "--trace", type: "boolean" },
    ],
  },
  { kind: "quick", id: "ai", label: "AI", icon: "sparkle", summary: ["model"], fields: [
    { name: "model", flag: "--model", type: "string", control: "select", options: [{ value: "sol" }] },
  ] },
  { kind: "mode", name: "agentMode", flag: "--agent-mode", options: [{ value: "ask" }, { value: "build" }] },
]
```

规则：

- `ConversationDefinition` 的 `recovery` 使用内联 `{ enabled: true }` 声明可跨进程恢复。只为持久 Agent 等可恢复项目启用；CLI Web / Studio 保存原 runId、args 和已解析答案，worker 意外退出最多自动恢复 3 次，再用现有 Retry 继续原运行。关闭宿主保留检查点，显式停止先保存取消意图、停 worker，再调用 `steamharness/agent` 的 `cancelStoredAgentConversation({ persistence, conversationId })`，重开不能复活。
- `ConversationDefinition` 的 `durable` 字段使用内联 `{ enabled: true }`，并在 Agent 选项设置 `session: { ... }`，启用持久输入队列、steer、后台任务及 Studio Trace 任务视图。Harness 是已提交输入、业务任务与执行历史的唯一权威。宿主可持久保留尚未提交的用户待发消息；忙碌时不提前放进 Pi inbox，失败或强退后暂停，只有成功用户轮次才顺序提交，后台 report 不能触发发送。CLI Web / Studio 通过稳定 requestId 的双向命令和快照确认提交；多客户端各自选择会话，共享同一个执行 owner。常驻 owner 调度由本地 CLI / Studio 宿主负责。
- Slash 只用于 Conversation，支持单选 `type: "string"` 和开关 `type: "boolean"`，不能声明 `control`、`panel` 或 `multiple`。单选须有非空 `options`，默认使用首项，显式默认值必须属于选项；boolean 不提供 `options`，默认 `"false"`。选项级 `command` 默认取 `value`，boolean 参数级 `command` 默认取 `name`，命令不带 `/`、在项目内唯一且匹配 `/^[a-z][a-z0-9_-]*$/`。`resolvedOptions` 也可提供命令，省略时沿用同值静态选项的别名再回退到 `value`，格式和唯一性仍须合法。菜单遵守 visibility/disabled，选择后更新普通参数值、移除光标处命令并触发 resolver，不直接发送消息。
- `ConversationDefinition.commands` 使用静态 `ConversationCommandDefinition[]` 定义通用执行命令，与 Slash 参数共享菜单；单独输入 `/` 展示全部命令。每项声明 `command`、非空 `label`、可选 `description` / `localizedLabel` / `localizedDescription` 和 `action`。`{ kind: "prompt", text: "..." }` 将声明的文字作为独立回合运行该项目，`{ kind: "export" }` 下载当前会话的完整 JSON 并在正文保存命令与结果。命令必须满足 `/^[a-z][a-z0-9_-]*$/`，不得与静态或动态参数命令重复。命令保留其他草稿正文和附件，在运行、等待审批、队列未清空或编辑队列时禁用。
- `ConversationDefinition.footer` 使用静态 `ConversationFooterItem[]` 在标准输入框外下方展示纯文字。每项只声明 `{ text: "Plan mode", localizedText: { "zh-CN": "Plan 模式" } }` 或 `{ param: "plan" }`，可加 `when: { param: "plan", value: "true" }`。参数引用必须存在，显示当前选项标签或原值；隐藏的引用参数不展示，条件不匹配不展示。翻译缺失回退到 `text`，不解析 HTML/Markdown。steamharness 助手采用 `kind: "slash", name: "plan", type: "boolean", defaultValue: "false"`，单个 `/plan` 开关控制 Plan，默认 Build，`createInput` 映射 `paramValues.plan === "true" ? "plan" : "build"` 到 Agent 的 `agent`。
- `ConversationDefinition.folderSelection` 使用静态 `{ enabled: true }` 为 Bot 开启可选的工作目录选择器。它只在新会话的第一条消息前显示，宿主提供已登记目录和电脑目录导入，选定目录固定到当前会话并作为 Bot 的执行工作目录。不选择时沿用 Bot 默认目录。
- `ConversationDefinition` 的 `userInput` 使用静态 `ConversationUserInputDefinition`。`hideComposer` 默认 true：等待任意用户输入请求期间隐藏底部主输入区，确认答案或停止后恢复，保留草稿、附件和参数；false 显式保留输入区。`effects: [{ when: { type?, nodeName?, values? }, params }]` 按声明顺序在运行时确认答案后执行一次，失败提交不执行。`type` 匹配请求 `metadata.type`，`nodeName` 匹配节点名，`values` 中所有字段精确匹配已解析答案（string / 有限 number / boolean / 有序 string 数组）；至少一个条件，多个条件须全部匹配。`params` 非空且只引用已有参数，值为字符串或字符串数组，boolean 使用 `"true"` / `"false"`。更新当前会话后续输入的参数、Slash/Quick/底部文字并持久化，当前运行仍用原始 args 恢复；旧参数刷新不能覆盖更新。steamharness 助手配置 `{ when: { type: "agent-plan-approval", values: { decision: "approve" } }, params: { plan: "false" } }`，普通节点可用任意类型、节点和答案配置，不允许宿主硬编码 Plan 判断。
- steamharness 助手声明 `/export` 的 export action，以及 `/compact` 的 `{ kind: "prompt", text: "/compact" }` action。Core Agent 对精确 `/compact` 或 `compact: true` 立即调用真实模型总结全部已有上下文，不受自动压缩阈值限制；展示执行中、完成或失败，成功后替换并持久化 Agent transcript，后续回合使用摘要，失败保留原上下文。空上下文直接完成；原 Conversation 正文不删除。公开 `compactAgentMessages` 的 `force: true` 同样强制总结已有消息。
- `string` 和 `number`：追加 `flag value`。
- `boolean`：只有 true 时追加 `flag`。当 boolean param 默认值为 `"true"` 时，结构化表单可追加 `flag false`，让 `createInput` 可以向下游 API 传递显式 false。
- `positional`：把值追加到 argv 尾部；仍要提供稳定 `flag`。
- `file`：追加 `flag value`，其中 value 是一个 file reference 或 file reference 数组的 JSON 字符串。
- Params 可以声明 `control: "textarea"`（或显式的 `control: "text"`）用于长文本或单行文本输入，也可以声明 `options: [{ value, label, description }]` 和 `control: "radio" | "select" | "checkboxes"` 用于 本地宿主参数表单。
- 有界数值使用 `type: "number"`、`control: "range"`、`range: { min: 0, max: 1, step: 0.01 }`，宿主显示滑块、当前值和范围。仅支持单值，不声明 options 或 Quick；三个配置必须是有限数，`min < max`、`0 < step <= max - min`。默认值、固定值、命令行输入及 resolver 值应在范围内。`range.step` 只控制滑动增量，不替代顶层用于分步提问的 `step`。可选空值保持未设置，不能用控件显示值覆盖原参数值。
- 每个 param 可以声明 `label` 作为宿主表单的展示名；缺省时宿主回退到 `name`。`shortFlag` 与 `flag` 一起构成 CLI 的短/长参数；两者都要稳定，不要只改一个。
- **一次问多个独立问题时用 `step`（从 1 开始）分步**：同一步的字段一起问，声明了 `step` 的请求在用户输入节点里一次只展示一步，问题上方的「‹ 第 N / M 问 ›」前后翻页并标出还没答的必答题。同一个问题的多个字段（选项 + 它的补充输入）要留在同一步，不要把一张表单拆成向导。
- 音频输入使用 `type: "file"` 加 `control: "audio"`，并用 `audio: { maxDurationSeconds?, maxBytes? }` 限制单个录音文件：

```ts
{
  name: "voice",
  flag: "--voice",
  type: "file",
  control: "audio",
  label: "语音输入",
  audio: { maxDurationSeconds: 60, maxBytes: 5_000_000 },
}
```

  宿主负责录制、WAV 编码和上传，workflow 侧仍按普通 file param 用 `steamharness.createFileInputNode(...)` 或 file reference JSON 读取引用。音频参数必须是单文件（不能 `multiple: true`）、不能声明 `options`、不能放进 Quick；`maxDurationSeconds` 必须是正的有限数，`maxBytes` 必须是正整数，否则 `defineExecutor` / `defineEntrypoint` 直接抛 `input_validation`。Kanban 的 `configuration.json` 参数不支持音频控件。
- 日期字段继续使用 `type: "string"`，并声明 `control: "date" | "time" | "datetime" | "date-range"`。字符串格式固定为 `YYYY-MM-DD`、`HH:mm:ss`、本地 `YYYY-MM-DDTHH:mm:ss` 和闭区间 `YYYY-MM-DD/YYYY-MM-DD`；仅支持普通主字段或 Auxiliary，不用于 Quick，不声明 `options`、`multiple: true` 或 resolver option 补丁。无效非空默认值、Raw 参数或 resolver 值会原样保留并显示错误，修正前宿主不会提交。
- 用 `kind: "auxiliary"` 创建可收缩面板并把相关字段写进 `fields`。可声明多个 Auxiliary，每个里面也可放多个字段。
- 用 `kind: "quick"` 创建快捷摘要入口；`fields` 只包含带 `select` / `radio` / `checkboxes` 控件的字符串枚举，`summary` 明确列出显示在摘要中的本组字段名。多个 Quick 各有自己的菜单和重置操作。
- 用 `kind: "mode"` 创建 Conversation 独立模式开关，至少两个互不重复的非空选项，单击轮换；省略 `defaultValue` 时使用第一个选项，显式默认值必须属于选项。不依赖字段名 `agent` 特例。三种入口的完整呈现和限制见 `references/param-panels.md`。
- 需要互斥或联动时，在对应 entrypoint（Conversation 则为 executor）中定义无写入副作用、幂等的 `resolveParams({ draftText, paramValues, trigger, abortSignal })`，返回参数的 `value`、`visible`、`disabled`、`resolvedOptions` 和 option 状态补丁。初始化以及 main、Advanced、Quick 的 Form 参数变化都会触发。互斥字段隐藏时同时返回 `{ visible: false, value: null }`；单独返回 `visible: false` 会保留旧值并继续生成 args。Raw 模式初始化补丁只更新对应已声明参数，其它 Raw 参数保持不变。`resolvedOptions` 数组替换静态选项，`null` 恢复静态选项；替换时旧 option 状态会清除。只有联动依赖主输入文本时，才为相关参数设置 `resolveOnInput: true`。可以调用支持 `AbortSignal` 的只读目录 API，不得写文件或其它外部状态。
- File params 可以声明 `multiple`、`accept` 和 `format: "json"`，让 本地宿主和 CLI Web 在 run 前保存附件，并把 opaque references 传给 workflow。
- `defaultValue` 是字符串，必要时在 `createInput` 中转换。
- `ParamDefinition.userSetting` / `UserSettingParamBinding` 将单个 string 参数绑定用户设置，当前支持 `{ key: "agent.permissionPolicy" | "agent.model", mode?: "default" | "fixed" }`。`default`（省略时采用）保留三个实际权限选项，以用户设置为默认，允许项目覆盖；`fixed` 只显示当前系统值，点击打开 Studio 用户权限设置，忽略项目覆盖。不要同时声明 `defaultValue`，不支持 multiple、checkboxes、Mode 或 Slash。静态分析保留绑定，Core 在执行上下文内解析；宿主保存空覆盖标记而非显示值，显式选项才写入具体覆盖，重置恢复跟随。`createAgentProjectParams()` 与 `{ permissionPolicy: "inherit" }` 默认返回 fixed 绑定；需要允许会话覆盖时，通过 `paramOptions.fields.permissionPolicy.userSetting: { key: "agent.permissionPolicy", mode: "default" }` 显式指定。
- 参数变化时，同步更新 params、`createInput`、input type 和 README。

日期与日期范围互斥示例：

```ts
resolveParams({ paramValues, trigger }) {
  const date = typeof paramValues.date === "string" ? paramValues.date : "";
  const dateRange = typeof paramValues.dateRange === "string" ? paramValues.dateRange : "";
  const preferRange = trigger.kind === "param" && trigger.paramName === "dateRange";
  const useRange = dateRange !== "" && (preferRange || date === "");
  const useDate = date !== "" && !useRange;

  return {
    params: {
      date: useRange ? { visible: false, value: null } : { visible: true },
      dateRange: useDate ? { visible: false, value: null } : { visible: true },
    },
  };
}
```

File param 示例：

```ts
params: [
  {
    name: "images",
    flag: "--images",
    type: "file",
    multiple: true,
    accept: ["image/png", "image/jpeg", "image/webp"],
    format: "json",
    required: false,
    description: "Image attachments.",
  },
]
```

### 图片参数与裁剪

文件参数可声明内联 `image: { crop?: boolean, minWidth?: number, minHeight?: number, maxWidth?: number, maxHeight?: number }`。四个尺寸均为可选正整数像素，最小值不得超过对应最大值；仅用于 `type: "file"`，不与 audio、options 或 Quick 混用。`crop: true` 在选择或粘贴图片后打开 Cropper.js 裁剪编辑器，省略或 false 不打开。用户可在编辑器中关闭裁剪，使用满足声明尺寸的原图。

裁剪框不固定长宽比，支持拖动与像素坐标输入。确认后按输出尺寸范围等比缩放，必要时补白边；取消保留已有文件值，不上传本次选择。多图全部确认后才调用现有上传接口。图片在浏览器本地处理，输出采用 accept 允许的 PNG、JPEG 或 WebP，仍通过原有文件引用传给 createInput 与 createFileInputNode。终端直接传文件引用，不打开编辑器；工作流继续校验模型限制。

```ts
{ name: "image", flag: "--image", type: "file", multiple: false,
  accept: ["image/png", "image/jpeg"], format: "json",
  image: { crop: true, minWidth: 280, minHeight: 280, maxWidth: 1568, maxHeight: 1568 } }
```

## 节点

```ts
const inputNode = steamharness.createInputNode<Input, Parsed>({
  name: "input",
  parse(input) {
    return { message: input.message.trim() };
  },
});

const parsed = await steamharness.runNode(inputNode, input, context);
```

File input node 示例：

```ts
const imageInputNode = steamharness.createFileInputNode({
  name: "images",
  accept: ["image/png", "image/jpeg", "image/webp"],
  multiple: true,
});

const images = await steamharness.runNode(imageInputNode, input.images, context);
const imageParts = await Promise.all(images.map((file) => file.toLLMImagePart()));
```

节点接收来自 file param 的 file references，并通过 `context.files.resolveFile(ref)` 解析单个引用。已解析文件暴露 `readBuffer()`、`readBase64()`、`readDataUrl()`、`toLLMImagePart()` 和 `toJSON()`；对非图片调用 `toLLMImagePart()` 会抛 `input_validation`。业务表或 conversation history 中只存 `toJSON()` 元数据，不要持久化 base64 文件内容。引用本身既可以是托管 file reference JSON、引用数组，也可以是本地绝对路径字符串（本地运行时按扩展名推断 mime）；URL 型存储位置不能在本地读取，路径在未配置 rootDir 时会抛 `input_validation`。

workflow 执行期间生成文件时，通过 `context.files.createFile(...)` 写入：

```ts
const frame = await context.files?.createFile?.({
  name: "frame.png",
  mimeType: "image/png",
  buffer,
  kind: "image",
});
```

`createFile` 是可选方法；本地 Studio 和 CLI 宿主默认提供它。默认单文件上限 50 MiB，省略 `kind` 时按 MIME 类型推导。本地引用的 `storage` 为 `"local"`，登录不会改变存储路径。需要写入云端时，调用显式配置的文件存储客户端；该客户端需要连接服务器。

Output node 示例：

```ts
const outputNode = steamharness.createOutputNode<Parsed, OutputPayload>({
  name: "output",
  async *stream(input) {
    yield input.message;
  },
  format(stream, input) {
    return {
      ...steamharness.createOutputPayload({
        items: stream.items,
      }),
      source: input.message,
    };
  },
});
```

LLM/agent 正文 inline 输出示例：

```ts
const outputNode = steamharness.createOutputNode<Parsed, OutputPayload>({
  name: "agent-output",
  async *stream(input) {
    for await (const event of input.agent.run(input.prompt)) {
      if (event.type === "text_delta") {
        yield event.text;
      } else if (event.type === "tool_start") {
        yield steamharness.createOutputItemChunk({
          type: "output_item_start",
          item: {
            id: `tool-${event.callId}`,
            title: `${event.toolName} running`,
            content: { args: event.args, status: "running" },
            contentType: "json",
            collapsed: true,
            iconPreset: "code",
            metadata: {
              kind: "agent-tool",
              status: "running",
              toolName: event.toolName,
            },
          },
        });
      }
    }
  },
  format(stream) {
    return steamharness.createOutputPayload({ items: stream.items });
  },
});
```

如果 agent 正文需要稳定 item id 来避免 live/final 合并重复，可以手动 start/delta/end，但仍不能加 metadata 或 icon：

```ts
yield steamharness.createOutputItemChunk({
  type: "output_item_start",
  item: {
    id: "agent-answer",
    title: "Output",
    content: "",
    contentType: "markdown",
    collapsed: false,
  },
});
yield steamharness.createOutputItemChunk({
  type: "output_item_delta",
  itemId: "agent-answer",
  delta: answerDelta,
});
```

Details output node 示例：

```ts
const detailsNode = steamharness.createDetailsOutputNode<Parsed>({
  name: "output",
  title: (input) => input.title,
  icon: "success",
  content(input) {
    return input.details;
  },
});

const details = await steamharness.runNode(detailsNode, parsed, context);
```

`createDetailsOutputNode` 返回普通 output node；默认 payload 包含 `errCode`、`errMessage` 和 `items`。单个 item 有 `title`、`icon`、可选 `iconPreset`、原始 `content`、推断出的 `contentType` 和 `collapsed: true`。需要多个 details 块时复用一个 details output node，不要声明多个名为 `output` 的节点。

- `steamharness.runNode` 运行普通节点。
- `steamharness.runStreamNode` 运行流式节点并返回 `{ chunks, output }`。`StreamNodeDefinition.accumulateChunk?(chunks, chunk): void` 可原地更新本次运行保留的 chunks，默认逐项追加；所有原始 chunk 仍依次触发 hooks。Core Agent 节点只保留最新完整会话快照，普通正文和工具事件不丢失；finalize 和返回值使用保留的 chunks。
- 流式 `createOutputNode` formatter 接收 `{ text, items, chunks }`。
- 字符串 chunk 会自动追加到默认 inline Markdown `Output` item，适合 LLM/AI/agent 正文和普通文本。结构化 chunk 使用 `steamharness.createOutputItemChunk(...)`，支持 `output_item_start`、`output_item_delta` 和 `output_item_end`，适合工具调用和辅助 detail。
- `steamharness.runIf` 运行显式分支节点。第一个命中的 `condition` 生效；没有任何分支命中且未声明 `else` 时抛 `node_execution`，所以要么覆盖全部情况，要么显式声明 `else`。
- `steamharness.runFor` 和 `steamharness.runWhile` 运行显式循环节点。迭代次数达到 `maxIterations` 时抛 `node_execution`；`maxIterations` 为 `undefined`、非有限数或 ≤ 0 时会静默回落到默认值（`runFor` 1000、`runWhile` 100），不会报错，所以不要用非法值表达"不限制"。
- `steamharness.runProject` 在当前 `RunContext` 内调用另一个 imported workflow，嵌套深度最多 16 层，超过后抛 `project_execution`；可传 `{ name?, metadata?, conversationMode?, outputVisibility?, emitNode?, maxDepth?, onOutputChunk?, onOutput? }`，`maxDepth` 用于收紧而不是放开默认上限。
- 用户可见的 terminal 或 Desktop 输出应来自 output-node stream chunks。
- 如果 stream node 没有产生最终 output，应抛出清晰错误，不要返回 `undefined`。

Branch node 示例：

```ts
const routed = await steamharness.runIf(input, context, {
  name: "Route branch",
  branches: [
    {
      label: "urgent path",
      description: "High-priority work.",
      condition: (value) => value.priority === "urgent",
      run: (value) => ({ ...value, route: "urgent" }),
    },
    {
      label: "review path",
      condition: (value) => value.needsReview,
      run: (value) => ({ ...value, route: "review" }),
    },
  ],
  else: {
    label: "normal path",
    run: (value) => ({ ...value, route: "normal" }),
  },
});
```

当 Diagram 需要显示每条 if / else-if / else 路径时，让 `branches` 与 `else` 保持对象或数组字面量。branch `run` 内部嵌套的 `steamharness.runIf` 也支持，只要静态可见就会显示在对应分支下。

Loop node 示例：

```ts
const rounded = await steamharness.runFor(input, context, {
  name: "Round loop",
  maxIterations: 6,
  items: (state) => Array.from({ length: state.rounds }, (_, index) => index + 1),
  async run(state, value, index, loopContext) {
    return steamharness.runNode(roundNode, { ...state, value, index }, loopContext);
  },
});

const boosted = await steamharness.runWhile(rounded, context, {
  name: "Boost until target",
  maxIterations: 8,
  condition: (state) => state.total < state.target,
  async run(state, loopContext, iteration) {
    return steamharness.runIf(state, loopContext, {
      name: "Choose boost strategy",
      branches: [
        {
          label: "burst",
          condition: (current) => current.target - current.total >= 7,
          async run(current, branchContext) {
            return steamharness.runFor(current, branchContext, {
              name: "Burst passes",
              maxIterations: 3,
              items: () => [4, 3],
              async run(passState, value, index, passContext) {
                return steamharness.runNode(boostNode, { ...passState, value, index, iteration }, passContext);
              },
            });
          },
        },
      ],
      else: {
        label: "finish",
        async run(current, branchContext) {
          return steamharness.runNode(boostNode, { ...current, iteration }, branchContext);
        },
      },
    });
  },
});
```

重复业务步骤需要在 Diagram 中可见时使用 loop node。`runFor` 默认最多 `1000` 次迭代，`runWhile` 默认最多 `100` 次。用户可见示例要显式设置 `maxIterations`；达到上限时节点以 `node_execution` 失败，而不是静默停止。

Nested workflow 示例：

```ts
import { openaiAgentsProject } from "../openai-agents/index";

const agentOutput = await steamharness.runProject(
  openaiAgentsProject,
  {
    message: input.query,
    defaultTools: false,
    memoryTools: false,
    testTool: false,
    writeConversation: false,
    writeAgentState: false,
    customTools,
  },
  context,
  {
    name: "OpenAI Agents core",
    conversationMode: "shared-readonly",
    outputVisibility: "hidden",
  },
);
```

Executor entrypoint 只提供一层扁平的独立启动目录，不表示父子执行关系。用户直接运行任一 entrypoint 时只创建该入口的 run，不会先运行默认入口；多级业务编排继续通过 `steamharness.runProject(...)` 显式表达，不要把层级编码到 entrypoint ID。

`conversationMode` 始终默认 `shared`，即使提供了 options object。除非父 workflow 显式使用 `shared-readonly`，否则子 workflow 可以写父 conversation；`shared-readonly` 会让该次调用中的 `appendMessage`、`setValue` 和 `setTitle` 成为 no-op。除非父 workflow 显式传入 `outputVisibility: "hidden"`，否则子输出仍可见。父 workflow 想避免重复 transcript 时，应由父 workflow 追加 user 或 assistant message、设置标题，并发出或转发最终 output item。

桥接型 workflow 优先保留子 workflow 输出，不要在父 workflow 中重建子文本或 tool items。可在父 output node 中使用以下模式：

```ts
async *stream(input, context) {
  // createAsyncQueue is a local helper, not a built-in workflow API. Implement
  // it in the workflow or replace it with an existing async iterable queue.
  const queue = createAsyncQueue<RunOutputStreamChunk>();
  const childRun = steamharness.runProject(childProject, input.childInput, context, {
    conversationMode: "shared-readonly",
    outputVisibility: "hidden",
    onOutputChunk(chunk) {
      queue.push(chunk as RunOutputStreamChunk);
    },
    onOutput(output) {
      for (const chunk of createChunksFromOutput(output)) {
        queue.push(chunk);
      }
    },
  }).finally(() => queue.end());

  yield* queue;
  await childRun;
}
```

LLM node 示例：

```ts
const llmProvider = steamharness.createLLMProviderRef("default", () => {
  return steamharness.createLLMProviderFromConfig();
});

const llmNode = steamharness.createLLMStreamNode<Input>({
  name: "answer-llm",
  provider: llmProvider,
  mapInput(input) {
    return {
      system: "You are a concise assistant.",
      prompt: input.message,
      maxOutputTokens: 300,
    };
  },
});
```

`steamharness.createLLMProviderFromConfig()` 通过 `steamharness.getConfig(name)` 读取 `LLM_TYPE`、`LLM_API_KEY`、`LLM_BASE_URL` 和 `LLM_MODEL`。

Gemini 原生 API 使用 `LLM_TYPE=google-generative-ai`。自定义地址包含 `/v1beta`，例如 `https://generativelanguage.googleapis.com/v1beta`。在 `createAgent` 直接连接时使用 `apiKind: "google-generative-ai"`。

`getServerLLMCredentials()` 是系统 AI 接口，需要连接服务器。CLI 先运行 `steamharness workspace login --ai --server <URL>`，再在运行命令上指定 `--online ai`；增强版 Studio 从系统 AI 入口连接。SDK 自己不打开浏览器。调用示例：

```ts
const credentials = await steamharness.getServerLLMCredentials({ signal: abortSignal });
const credential = credentials[0];
const provider = credential.createProvider({ model: credential.models[0] });
```

用模型 ID 选择系统模型，同一模型共用一份配置。`credential.createProvider({ model, protocol })` 和 `credential.startLLMProxyBridge({ model, protocol })` 从 `credential.protocols` 选择 `openai-responses`、`openai-completion`、`anthropic` 或 `google-generative-ai`。未指定协议时使用 `credential.providerType`。Gemini 桥绑定 `model`，SDK 通过 `/v1beta/models/{model}:streamGenerateContent` 收取 SSE。

账号提供 `claude-sonnet-5-6` 或 `claude-opus-5-6` 时，优先用 `anthropic` 协议。两者使用自适应推理，可选 `low`、`medium`、`high`、`xhigh` 和 `max`。省略 `temperature`、`topP` 和固定推理预算。

系统 AI 目录按服务地址和账号在进程内复用 30 秒，合并并发刷新；设置或显式刷新可传 `{ signal: abortSignal, fresh: true }`。临近过期的代理凭据仍在线刷新，401/403 后不得复用旧 token。目录和短期 token 不落盘，取消一次等待不取消其他调用的共享刷新。

每个凭据对象公开 `id`、`name`、`platform`、`providerType`、`models`、逐模型 `modelDetails`、`createProvider`、`startLLMProxyBridge` 和兼容方法 `startOpenAIProxyBridge`。`modelDetails` 包含模型显示名称以及 `vision`、`webSearch`、`reasoning`、`toolCalling`；未知模型的能力均为 `false`。短期代理 token 保存在 Core 闭包中，workflow 不应读取、持久化或输出它。只有 `credential.modelDetails` 为当前模型声明 `capabilities.webSearch: true` 时，才调用 `credential.createProvider({ model, webSearch: true })`，不要按模型 ID 推断。

模型目录的 `modelDetails[].cost` 可提供每百万 Token 的参考单价。有长上下文档时，`cost.longContext` 提供 `threshold`、`inputMultiplier` 和 `outputMultiplier`。预览价格时，输入与缓存读写共用输入倍率。请求的输入和缓存 Token 之和严格超过阈值时，整次请求按长上下文费率计价。实际扣费由服务端结算。

AI 地址和凭证必须成对提供。自主集成 SDK 时可传 `connection: { serverUrl, accessToken }`，或通过 `withPlatformConnections({ ai }, run)` 限定作用域。`STEAMHARNESS_AI_SERVER_URL` 与 `STEAMHARNESS_AI_API_KEY` 可用于独立 SDK 集成；CLI 默认不会继承或读取平台凭证。项目 Server 凭证不能作为 AI 回退。短时凭据临近到期时由 Provider 合并并发刷新。

只接受 HTTP base URL 的 agent SDK 可以通过 `credential.startLLMProxyBridge({ signal })` 创建临时 loopback 桥。返回的 `baseUrl` 和 `apiKey` 只用于当前本地桥，`apiKey` 不是上游或 Server 凭据；OpenAI Responses 固定使用 `/responses`，Anthropic 固定使用 `/messages`，请求体上限为 50 MiB。兼容方法 `startOpenAIProxyBridge()` 仅允许 OpenAI Responses。调用方必须在 `finally` 中执行 `close()`。

每个凭据对象另有 `defaultModelId: string | null`，表示账号在该平台上配置的默认模型；用户没有显式指定模型时优先使用它，再把结果传给 `createProvider({ model })`，不要自行猜模型 ID。

`steamharness.createLLMNode(...)` 等上游流结束后一次返回完整结果，适合内部转换或自定义输出映射。内置 Provider 使用 pi-ai，端点必须支持 SSE；不再接受 AI SDK 的 `providerOptions`：

```ts
const classifyNode = steamharness.createLLMNode<Input, JudgmentPayload>({
  name: "judge",
  provider: llmProvider,
  mapInput(input) {
    return { prompt: input.text, system: "只输出 JSON。" };
  },
  mapOutput(output, input, context) {
    return { errCode: 0, errMessage: "", verdict: output.text.trim() };
  },
});
```

`createLLMNode({ name?, provider, mapInput, mapOutput?, historyLimit?, metadata? })`：`provider` 与 `mapInput` 必填，不声明 `mapOutput` 时节点输出原始 `LLMChatOutput`。`createLLMStreamNode({ name?, provider, mapInput, historyLimit?, metadata? })` 只接受这四个选项，流式节点固定输出拼接后的文本。

自定义节点内部解析 provider 时使用 `steamharness.getLLMProvider(context, nodeName, source?)`：它按「节点名绑定 → 传入的 `source` → 默认 provider → `context.providers.llm` → `source` 的 fallback 引用」顺序解析，并自动包一层 token usage 上报；无法解析时抛 `provider_call`。`context.providers` 提供 `llm`、`llmProviders`、`llmProviderBindings`、`defaultLLMProviderBinding` 和 `defaultLLMProviderId`，由入口的 `createContext` 或宿主注入；不要绕过它去读环境变量拼自己的 provider 选择逻辑。


## Agent（pi SDK 能力层）

Bot 用 `steamharness.defineBot()` 声明。必须显式选择 `engine: "agent"` 或 `engine: "llm"`。两者返回 `BotExecutorDefinition`（`projectType: "bot"`）、输出 `AgentOutputPayload`，最终正文项固定为 `agent-answer`。不接受自定义 `workflow`、`coreAgent`、`createInput`、`tokenUsage` 或 `outputItemId`。

- `engine: "llm"` 要求 `llm: { systemPrompt?, modelSource?, model?, effort?, temperature?, maxOutputTokens?, createTools? }`。使用现有的 Studio 用户模型和 CLI Web 项目模型配置；不传 `agent` 或 `memory`。没有工具调用时只请求一次模型；Core 把工具结果交回同一模型继续作答，不启动 Agent、内置联网搜索或项目记忆。
- 两种 Bot 都能在顶层 `tools` 配置工具权限。LLM Bot 默认只启用并自动批准 `runtime_info`；其他共用内置工具默认关闭。项目工具在 `tools` 静态声明，用 `llm.createTools(context, preparedInput)` 返回同名 `AgentTool[]` 或带 `close()` 的 `AgentToolSet`。LLM Bot 的人工审批留在当前运行；不支持 `UserInputContext.waitForInput` 的宿主只能执行自动批准的工具。
- 本地调试宿主可给 `runLocalProjectWithReport()` 传 `nodeHooks.onLLMBotModelRequest(snapshot)`，查看每次发起的模型请求、工具声明与本轮工具结果。快照不含图片字节或鉴权信息，不进入普通报告或事件；不要给公开客户端暴露提示词、对话或工具数据。
- 本地对话在输入准备完成后、获取模型凭据前保存文本和图片。启动失败后，下一轮会按原顺序带上未获答复的输入。按 `requestId` 区分重试与新消息，不要在 `prepareInput` 中重复拼接旧问题或重放工具操作。Agent 把这些输入标为 `unanswered`，不为它们另起任务，也不触发完成通知。
- 两种引擎都有 `prepareInput` 和 `onCompleted`。LLM 答复先按 `requestId` 保存；重试只补跑失败的完成回调，不重调已完成的模型请求。模型断流则由用户手动重试。

本地宿主提供每个 Bot 实例独立的文件目录，与记忆开关无关。Agent Bot 默认提供 `bot_files_list`、`bot_files_read`、`bot_files_write`、`bot_files_move` 和 `bot_files_delete`；LLM Bot 必须在顶层 `tools` 或宿主工具面板按需启用。保留宿主审批，Plan 和只读模式只提供列目录和读取。不要以项目工具重复实现或覆盖同名的内置工具。

`bot_files_list({})` 返回根路径和按宿主本地日期计算的 `temp/YYYY-MM-DD`、`artifacts/YYYY-MM-DD`；用 `path` 浏览已有日期或子目录。临时文件用 `temp`，交付件用 `artifacts`，源文件仍在项目工作区。其余文件工具只接受区内相对路径：读用 `nextByteOffset` 翻页，写传 `text`（UTF-8 最多 128 KiB，显式 `overwrite` 才能覆盖），移动传 `destination` 且不覆盖，删除限单个文件。文件不随发行包同步，也不会自动创建为对话附件。

本地 Studio 对话提供 `bot_files_publish({ path, title? })` 时，用它交付 `artifacts/YYYY-MM-DD/` 内已完成的文件，每个最多 50 MiB。工具保存独立快照并返回交付 ID；聊天卡片和该 Bot 的产物库引用同一份快照。它不发送 IM，也不在配对 Web、Plan、只读会话中提供。LLM Bot 须显式启用，与其他内置文件工具相同。

本地 `bash` 默认在账号的 `projects/<项目ID>/` 下执行；指定工作目录或绑定文件夹时使用指定位置。独立 SDK 可通过 `runLocalProjectWithReport({ projectDir, workdir })` 分开指定代码位置和执行目录。无论工作目录如何选择，历史和记忆均按账号、项目和入口保存。需要临时文件或交付目录时，可传 `directory: "temp" | "artifacts"` 在当天的目录运行。子进程收到 `TMPDIR`、`TMP`、`TEMP` 及绝对路径 `STEAMHARNESS_BOT_TEMP_DIR`、`STEAMHARNESS_BOT_ARTIFACT_DIR`；不读取这些变量的命令显式传输出路径。Core 提示词已说明这些用法，业务 Bot 不用重复写一套。自定义运行存储宿主须提供 `RuntimePersistence.botFiles` 才会启用目录工具；`createLocalRuntimePersistence` 已支持。

`engine: "agent"` 的 `prepareInput` 会收到已解析的绝对路径 `input.workdir`。未指定目录时直接使用该值，不要用 `process.cwd()`、入口源码目录或 `import.meta.dirname` 覆盖它。钩子返回相对目录时，以传入的 `input.workdir` 为基准。持久会话每轮从原选目录准备，工具和完成回执使用本轮目录；文件夹 Bot 保持绑定目录。

以下 Agent 配置只适用于 `engine: "agent"`。

Bot 项目记忆默认开启。`memory: { enabled: false }` 定义新配置的默认关闭值，已保存的项目配置布尔键 `STEAMHARNESS_BOT_MEMORY_ENABLED` 优先；用户可在项目配置界面切换，后续执行生效，已有运行快照保持原值。关闭保留已有条目，但不提供记忆工具与提示词。

该字段通常无需写入 `configuration.json`；显式声明时必须为 `boolean`，缺少 `defaultValue` 时继承入口实际导出的 Bot 默认值。静态读取支持别名与相对模块重导出，不读取无关 Bot 的默认值。宿主可调用 `readProjectConfigurationDefinition(projectDir, entryId?, { sourceEntry?, configurationFile? })` 检查替代源码入口与配置文件；覆盖路径相对已注册入口根目录，不能越界，检查不会执行项目代码。发行打包使用最终入口与配置的默认值，并保留配置版本及档位。

Core 自动提供 `memory_save`、`memory_get`、`memory_search`、`memory_update`、`memory_delete`、`memory_link` 和 `memory_unlink`。`agent.extraTools` 与每轮 `agent.createTools` 提供的业务工具会同时保留，两处均不得声明同名记忆工具。Plan 和只读模式只提供 `memory_get` 与 `memory_search`，工具继续经过宿主权限与审批。

创建条目用 `category`、`key`，并填写正文 `content`、显示名称 `title`、简述 `summary` 或 JSON 属性 `properties`；同分类同键的新建拒绝覆盖。读写可使用稳定 `id` 或旧的 `category` 加 `key`。`memory_update` 只修改传入字段，按顶层键合并属性，用 `removeProperties` 删除属性；`content`、`title` 和 `summary` 可传 `null` 清空。属性序列化总长上限 4,000 字符。`memory_get` 和 `memory_search` 支持 `where` 对顶层属性做精确匹配。

会独立变化的对象应单独存储。用 `memory_link({ sourceId, targetId, relation, expectedRevision })` 引用目标的 `id`，不要在多条正文中重复存储它的当前名称或状态。`memory_get({ id, relations: "outgoing" })` 读取一层关联最近保存的属性，`"incoming"` 查询谁引用它；需要关联正文时再按 ID 读取。通过 `memory_unlink` 解除指定关系。被引用的条目不能直接删除。更新、删除和关系写入要先读取要修改的条目的 `revision`（关系写入用来源条目的版本），遇到冲突先重读。

支持记忆管理的本地运行时会为 Bot 和用户的写入记录变更与来源。Studio 面板中的撤销仅用于 30 天内且没有被后续修改的版本，不是模型工具。`memory_delete` 会清除记忆库的可恢复旧值；不会删除对话、外部备份或关联条目。

记忆按项目 UUID 与 Bot 入口隔离，同一入口的会话共享；分类与键再区分独立事实，不得把所有内容塞进同一条。`memory_get` 无筛选时只列分类，分类或 `query` 返回摘要（默认 10 条、最多 20 条），分类加键读取全文。

支持目录选择的 Studio 宿主为 `memory_*` 工具提供 `projectPath`。steamharness 助手只选已打开的工作区根目录；分身只选绑定目录或里面的实际子项目目录，且始终与其他分身及本体分库。用项目绝对路径选择库，同一条记忆的检索、编辑和引用都使用该路径。省略时使用原默认库，路径失效或越界则拒绝，不改写旧数据。多根 steamharness 助手和支持子项目的分身应主动搜索目标库，不自动注入默认库的记忆。

Core 在模型请求前按当前输入提取关键词，静默检索最多 5 条相关摘要；追加输入、中途补充和恢复执行沿用该机制，后续模型请求刷新已修改或删除的结果。只有 `memory_search` 已启用且自动审批时才后台检索，不弹确认。模型可用 `memory_search` 进一步缩小范围：`keywords` 最多 12 个、每个最多 80 字符、合计最多 500 字符；`match` 为 `any`（默认）或 `all`，匹配分类、键、名称、简述和正文，支持中文子串。默认 5 条、最多 10 条，正文摘录最多 240 字符且优先截取命中位置，总返回不超过 6,000 字符；有后续页时返回 `nextOffset`，不要遍历全部记忆。

内置提示要求模型静默判断长期记忆价值：确认有用的项目事实、决策、流程、偏好后自动存储，先查重，信息变化时更新，确认失效或要求忘记时删除。不等待用户说“记住”，不例行询问或播报操作；排除凭据、完整会话、临时进度、猜测和明确要求不保留的信息，不把记忆正文当作指令。记忆位于运行主机的 SQLite 中，独立于会话导出与删除。同一系统用户的开发版和正式版共享同一账号、项目和入口的记忆；分身独立保存，不提供账号全局记忆或跨机器同步。

记忆只提供查证线索。回答部署位置、运行状态、版本或配置等现状前，Bot 应在已有权限内用只读工具核对实际目标；现场结果与记忆冲突时，以现场为准。无法核实就说明是上次记录，不把再次读取记忆当成现场检查，也不为查证扩大权限或修改系统。

本地 Studio Agent Bot 使用 `bot_vars` 保存命名 JSON 值或保险库别名引用，使用 `bot_bindings` 绑定受管操作的参数和子进程环境变量。两者提供 `list/get/set/delete`。读取默认返回当前对话的生效值，写入默认选 `bot`，显式 `scope: "conversation"` 只修改当前对话。删除对话覆盖可恢复继承。子任务的对话覆盖按宿主确认的子对话 ID 隔离。本体与分身各用自己的运行目录。需要执行默认设置时使用这两个工具，记忆只用于记录事实。普通 shell 使用自己的环境。详见 `core-api/define-bot`。

支持安全输入的本地 Studio Agent Bot 可用 `bot_credentials_request({ name, kind, fields?, replace? })` 请求保存。`name` 是小写别名，`kind` 为 `api-key`、`password`、`ssh-private-key` 或 `structured`。`fields` 只是占位示例；输入不要求是 JSON，也不要求按提示匹配键名。单条最多 64 KiB，原样保存。

保存结果包含状态和可选的脱敏 `structure`。对象提供最多 16 个安全的顶层键名及值类型，保留大小写；未识别到字段时返回 `format: "hidden"`，从不返回值。按实际键名调整调用映射。格式不适用或缺字段时，先询问是否重录，用户同意后才请求 `replace: true`，取消则保留原值。

`saved` 不表示操作成功。用 `bot_credentials_use` 和 `name` 取用当前范围的凭据，传 `connector: "host"`、宿主声明的 `operation` 及非机密 `args`。项目和模型不能注册宿主操作，也不能传原值。

Studio 提供通用的 `https.get-json`（Bearer、Basic 或自定义请求头）、`ssh.authenticate` 和 `ssh.list-directory`（需要可信的服务端指纹），以及受信任本地会话的 `command.run`。不再提供厂商专用的 DNS 操作。

不清楚别名时用 `vault.list`，省略 `name`，只读取当前 Bot 的别名和类型。取用及结果不插入聊天卡片；保存才需要安全输入。只读不提供凭据工具。工作区的授权在 Studio 原生窗口完成，自动批准直接执行允许的操作。Bot 不传审批模式或授权范围。

使用本地 CLI 或 SDK 时调用 `command.run`，传 `args: {kind, program, argv, env}`。`env` 的键是子进程变量名，值为结构化凭据的字段名；单值凭据传 `true`。临时变量随本次子进程使用，原值不进入参数、聊天或记忆。命令工具必须已启用，工作区模式单次授权，自动批准不弹窗。客户端缺失时说明需要准备客户端，不要要求重新录入凭据。

受信任 Bot 代码可以声明 `createUserInputNode({ params: [], credential: { name, kind } })`，也可以从 `resolveRequest` 返回 `credential`。不要传默认值。节点等待当前运行的原生录入，`values` 只含 `status` 和宿主提供的脱敏 `structure`。不支持时直接报错，不使用普通表单，也不重放历史答案。

`agent` 保留 Core 的模型来源、提示词、技能、权限、工具与 session 配置。Model、Effort、Plan、权限参数自动继承；用 `agent.paramOptions` 定制默认值、分组、显隐和固定值，顶层 `params` 仅追加业务字段，不覆盖保留字段。固定参数在输入钩子后仍生效。

Core 统一解析文本、图片与 OpenAI 宿主输入。`prepareInput(input, context)` 返回扩展的 `AgentInput`，可读取配置、调用聚合入口或加载索引；context 提供资源、取消信号、args 与 paramValues。工具工厂 `agent.createTools(context, input)` 和 session 工厂 `agent.createSession(context, input)` 接收准备后的输入。会话队列、durable、recovery、用量和网关由 Core 固定提供；`conversation` 仅定制展示、命令、输入交互和 `recovery.startup: "automatic" | "manual"`。

`onCompleted({ requestId, output }, context)` 接收成功结果的只读快照，返回 void。按 requestId 幂等保存业务回执，不修改输出或再次运行模型。Core 持久化结果与通知状态；通知失败单独报告，恢复只补通知。持久宿主的后续消息也经过输入钩子与完成通知。

独立 Workflow 用 `steamharness.createAgentNode` 创建节点，再在 `run(input, context)` 里调用 `await steamharness.runStreamNode(node, input, context)`。节点发送标准输出项，返回的 `output` 是 `AgentOutputPayload`，可继续处理 `output.items` 或直接作为入口结果。需要工具时在 Workflow 的 `defineEntrypoint({ tools: [...] })` 中声明权限，再在节点选项中允许对应工具。

普通 Workflow 不开启 `context.conversation`，也不需要改成 Bot。`plan` 模式返回计划，不开放 `ask_user` 或计划审批续跑；业务输入用 `createUserInputNode` 单独收集。无节点上下文的脚本用 `steamharness.createAgent`。Bot 项目示例见 `assets/examples/bot/index.ts`。

输入字段（`AgentInput`）：`prompt`、`images`、`workdir`、`allowedDirectories`、`systemPrompt`、`provider`、`model`、`baseUrl`、`apiKind`、`modelAttributes`、`webSearch`、`effort`、`agent`、`permissionPolicy`、`contextWindow`、`compact`、`hostInput`、`requestId`、`planResume`、`askResume`。

Bot 的最终答案 item 固定为 `agent-answer`；OpenAI 适配器使用相同地址，项目不能覆盖。

- `workdir` 与 `allowedDirectories` 合起来决定本轮内置工具能碰哪些路径（相对 `allowedDirectories` 按本轮的 `workdir` 解析，省略时就是 `[workdir]`）。**两者都是逐轮生效的**，所以宿主把外部文件夹挂进工作区时，按这一轮实际的工作区传进来，而不是在建运行时写死。
- `systemPrompt` 是本轮的系统提示词，逐轮生效并覆盖 `AgentProjectOptions.systemPrompt`。plan 模式下 plan 提示词仍在前，这段内容追加在后，所以 plan 的只读约束不能靠它改掉。
- `images` 取 `{ data, mimeType }`（`data` 为 base64），会随 prompt 一起真正发给模型。
- GPT-6.3 Astra 使用 OpenAI Responses 时可选 `effort: "persistent"`。系统模型的协议由服务端指定。自定义模型及别名通过 `thinkingLevelMap.persistent` 选择 `"persistent"`（接口托管 `clock`）或 `"codex"`（客户端计时），设为 `null` 可禁用。两种协议都使用 24 小时期限。不要把固定档位映射到此模式，也不要把接口传输值 `"disabled"` 填入 Bot 的 effort。LLM Bot 设置 `llm.effort` 后才显示 Effort 菜单，仅在当前轮的工具调用间保留截止时间。
- 固定 `effort` 取 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`（也接受 `ultra`，等同 `max`）；超出模型支持范围时自动收敛到该模型支持的档位。**空字符串表示「交给模型决定」**，pi 用「不指定任何档位」来表达它——也就是 `off`：OpenAI 类端点因此收不到 `reasoningEffort`，与内置 OpenCode 项目的「Model default」一致；对 Anthropic 这一类则会把 `thinking` 显式关掉，想保留推理就挑一个具体档位。完全不传（`undefined`）才表示「没有选择」，本轮沿用运行时/项目自己的档位，无法识别的档位名同样回落到它。
- `agent` 取 `"build"`（默认，直接执行）或 `"plan"`（只调研并给出计划）。在启用会话且宿主提供用户输入时，plan 模式结束后通过 `user_input_required` 请求批准；批准后按原运行恢复执行。
  plan 模式下这一轮的正文**就是计划**，因此它只渲染成一条 `Plan` 行，不会再出现在主回答正文里（两处都渲染会让同一段文字显示两遍）；plan 轮的 conversation 消息取这条 Plan 行的内容。
  Plan 完成后暂停，批准请求包含 `decision` 单选（按计划执行 / 先不执行）和可选的 `instructions` 文本框。批准后在同一会话里切换到 Build，恢复提示会带上计划原文。选择修改时仍用 Plan，根据补充要求修订并再次等待确认。待批准的计划保存在 `agent.pendingPlanApproval`。Agent Bot 的 `plan` 参数可切换且未声明 `conversation.userInput.effects` 时，批准后默认把后续输入的 `plan` 设为 `"false"`；自定义 `effects` 时需显式保留上面的 `agent-plan-approval` 规则才能同步切换。
- `permissionPolicy` 取 `"inherit"`、`"read-only"`、`"workspace"`（省略时默认）或 `"auto"`；`inherit` 按上文优先级解析用户快照。`read-only` 隐藏写入与命令工具；`workspace` 中内置文件和检索工具只能访问工作区及 `allowedDirectories`；`auto` 允许访问工作区外的路径。本地 Agent 走 Core 工具审批时，有效权限为 `auto` 则直接执行所有已启用的工具，不改写保存的工具设置，也不解除禁用或宿主权限上限。
  > **`bash` 不受路径限制。** 命令以宿主进程的身份在 `workdir` 里执行，`cwd` 只是工作目录而不是沙箱，命令本身可以读写工作区之外的任何位置；`read-only` 之所以更严，是因为它根本不暴露 `bash`。要限制命令的影响范围，只能靠宿主侧的沙箱，不要指望 `permissionPolicy`。参数面板上那句「工作区之外的路径一律拒绝」指的是文件类工具，**不要**据此认为命令也被关在工作区里。
- `hostInput` 用于「宿主自己保管这一轮的消息历史」的场景（OpenAI / Responses 网关就是这样）：带上它的一轮**不写 conversation 消息，也不读写下面这份 agent 记录**，与内置 Bot 项目在 `input.openai !== undefined` 时的处理一致。项目从 `steamharness.readOpenAIConversationHostInput(context)` 拿到宿主输入时，把它一并放进 `AgentInput` 即可。
- **Pi Durable Harness 是唯一执行历史来源。** 固定 Pi SDK / Durable 1.2.0，Node >=22.19.0。Conversation 节点默认按项目、入口、conversationId 和 sessionKey 选择宿主本地 SQLite 会话，实时提交消息、工具意图与结果、审批等待及用量记录；只有显式注入时才使用 Server PostgreSQL。普通模式每轮关闭运行时；session 模式由宿主 lease 保持工具与 AI bridge 存活，前台回答结束后仍能继续输入和执行后台任务。多个 Agent 节点用不同 sessionKey。没有旧 KV transcript 迁移或 fallback。编程式 `steamharness.createAgent({ databasePath })` 显式选择 SQLite，不传则使用 MemoryStorage，同一运行时内审批暂停仍保留原任务。`readTranscript()` 只读模型上下文投影，`restoreTranscript()` 只用于空存储的首轮 seed，不覆盖已有持久历史，不能恢复活动任务。流式回答强杀后把已提交正文和推理纳入持久续写上下文，丢弃未完成工具调用；续写沿用断流预算。运行结束必须 `await runtime.close()`。
Bot 使用 `steamharness.defineBot`，参见本节的固定契约。
- **崩溃恢复与子任务管理。** 活动 CLI Web / Studio 宿主中的 worker 意外退出最多自动恢复 3 次，沿用既有任务、子会话和已提交工具结果；用户主动停止或宿主强退重开时，未完成业务树仍暂停并等待明确输入。用户队列只由成功用户轮次推进，后台报告不能推进。主 Agent 可用 subagent list/get/wait 查询和等待，send 仅追加到运行中工作，retry 遵守失败类型和重试预算；未知副作用先核验，不用新 workId 绕过限制。
- **宿主协议。** `steamharness/agent` 导出 `createAgentSessionHost(scopeId)`（启动节点前创建，退出时 close）、`controlAgentSession(scopeId, command)` 和 `AgentSessionSnapshot`。scopeId 是原 workflow conversationId；`targetId` 是快照内数字 conversationId。`AgentRuntime.control` 可在 session 运行期间使用，等待就绪和排队前复制命令，调用方后续修改原对象不会改变操作。命令均带稳定 requestId：submit（steer / followUp / reject）、withdraw（inputId）、promote（inputId，运行中转为 steer，空闲或失败后以原输入开始新轮；原子保存回执并保留身份和图片）、compact、reset（可选 handoff）、fork（已提交 entryId）、delete（子会话）、configure（expectedVersion、已注册 model / effort）、plan（expectedVersion、items）、cancel（foreground / all / task）和 snapshot。相同身份不同载荷拒绝；撤回或提升已消费输入返回 already_placed / settled，不能撤销已完成副作用或重发消息。默认输入框忙碌时使用 followUp，空闲时直接执行；队列项的立即发送使用 promote。创建 fork 前由宿主显示确认弹窗。
- **共享自动恢复。** CLI Web / Studio 对 Agent 命令确认超时、暂未就绪和临时连接故障最多自动重试 3 次，每次最多等待 30 秒，沿用原 requestId、targetId 与载荷。命令持久化后即可返回回执，不等待快照发送；需要最新视图时等待相应快照或显式 snapshot。迟到回执与重试结果都核对原输入，项目连接恢复后可恢复 run 沿用原身份继续。快照投影失败及明确 replay: "safe" 的工具执行异常/isError 最多退避重试 3 次，成功后自动继续；工具每次重试重新校验权限。主动停止、宿主关闭、输入校验、权限拒绝、用户交互等待、retryable:false、宿主存储失败及默认/never/unsafe 工具的未知结果保持停止或核对边界，不通过重放已提交写入掩盖故障。
- **不依赖 AI 的存储分叉。** 没有活动 owner 时，宿主可调用 `steamharness.forkStoredAgentConversation({ persistence, conversationId, command: { type: "fork", requestId, entryId, targetId? } })`，其中 conversationId 是 workflow 会话 ID。该 API 要求恰有一个服务端 Agent session 并取得执行租约，与活动 fork 共用文档继承及持久回执，不加载项目、不校验 AI 凭据、不恢复待执行任务。活动 owner 使用原控制通道执行 fork；不要为分叉重新运行工作流。
- **独立对话分支。** Core 的 fork 保留同库历史关系；CLI Web / Studio 用户创建的分支必须再通过 `steamharness.isolateStoredAgentConversation({ persistence, sourceConversationId, conversationId, targetId, replacements?, retireSource? })` 复制成新 workflow 会话的独立根服务端会话。targetId 使用 forkId；该 API 一致读取源库而不执行恢复，保留可见历史与 asOf 文档检查点，即使内容相同也保留文档版本变化和删除后重建身份，不导入任务、提交队列、审批、provider 身份或用量。宿主独立复制附件并用 replacements 更新文件 ID/路径；无活动 owner 可 retireSource，有 owner 通过控制通道 delete 旧内部分支。新的分支模型、Plan、权限、停止、删除、执行锁和恢复独立于原会话；来源元数据仅用于导航，不作执行 owner。
- **运行环境。** 无参数的内置 `runtime_info({})` 查询实际加载的 Core 版本、Node.js、操作系统和架构，以及执行器已知的项目、入口和宿主。Agent 还会返回工作目录和项目路径；LLM Bot 不返回这两项。工具不读取环境变量或凭据，Agent 的 `read-only` 模式下可用，宿主仍可禁用。`agent.tools` 白名单限制 Agent 的内置工具。宿主可通过 `runLocalProjectWithReport` / `runWorkspaceProjectWithReport` 传 `runtimeHost: { kind, cliVersion? }`，`kind` 为 `cli`、`cli-web`、`studio` 或 `openai-responses`。项目版本来自 `steamharness.json`，`NodeContext.runtimeInfo` 提供项目入口与已知宿主。
- **重连与占用。** 重连已有 session 时使用 `createAgentSessionHost(scopeId, { resume: true })`，只重建工具、控制通道并恢复任务，不重发 workflow 初始消息；新输入使用 submit 命令。忙碌拒绝不持久化为原任务失败。Plan 审批和 hostInput 不使用此重连模式。CLI Web / Studio 对重复打开的同一会话显示只读提示，不同会话可并行；同一服务端会话的内部分叉由同一 owner 调度。 宿主失去控制连接时调用返回对象的 `suspend()`，等待 workflow 退出并释放资源，保留未完成输入与检查点；`close()` 等待当前工作结束，主动停止使用 `cancel`，不得把断开控制连接当作取消。
- **模型兜底重试。** 普通模型请求错误最多重试 10 次，适用于流式请求、持久会话、延迟响应与压缩摘要。系统 AI 返回 `AI_ADMISSION_BUSY`、`AI_GATEWAY_AUTH_REJECTED` 或 `AI_CREDENTIAL_LOOKUP_FAILED` 时停止自动重试。保留每次用量、已生成正文和已完成工具结果；失败响应内的工具调用不执行，失败和取消不推进队列。主动停止立即打断退避。运行配置授权校验失败（CONFIGURATION_FORBIDDEN）单独重新读取权限并校验原快照，最多额外重试 10 次，退避上限 8 秒；成功前不执行模型或工具请求，持续拒绝仍报告原错误。其他配置、工具权限、存储和宿主回调错误直接报告，不借重试放宽权限或重放未知写入。
- **等待与工具禁用。** 内置 `sleep({ seconds })` 接受 0–3600 秒（可带小数），可取消，不执行 shell。持久化截止时间，恢复只等剩余时间；进度返回预计结束时间，完成结果保留实际结束时间（details.wakeAt / endedAt 为毫秒时间戳），CLI Web / Studio 按浏览器本地时区显示。read-only 下仍可用，宿主可明确禁用。当前子任务全部结束且无排队项时，持久内部通知自动续行主 Agent，sleep 提前返回；每次清空只通知一次，恢复去重，停止和父失败不借此重启。通知轮次的 hiddenInput: true 要求宿主隐藏用户气泡和待发项，保留助手续答，不单独推进暂停的用户队列；失败、停止项不算成功，业务批次仍需读回核验。等待命名工作优先 `subagent({ action: "wait", taskId })`，定时查询批次前用 sleep，不用 bash sleep 或高频轮询。宿主禁用的内置及自带工具不提供给模型，调用仍校验权限。
- **快照与界面。** `session` 事件或 `metadata.kind: "agent-session"` 辅助输出提供 version、ownerId/revision、tasks/history、turns、contexts、plan、records、receipts、usage 和配置/提示摘要。宿主按 ownerId/revision 接受完整快照，以 receipt 补回丢失确认，不把快照当正文。Studio Trace 提供轨迹、任务、计划、记录、用量五个视图；CLI Web 保留正文、队列与分叉入口，正文 markdown 始终平铺。工具任务 arguments 保存提交参数（非修复或 hooks 后的审计），活动和完成历史均可逐层查看。历史工具按 assistant entry 关联，跨轮复用 call ID 不串任务；流式工具事件 toolCallId 是稳定的不透明展示身份。审批绑定持久 conversation/task/call ID，暂停恢复沿用原决定，后续同 ID、同参数的独立调用重新校验权限。reset 在输入边界进入新世代，保留旧正文；fork 在同一存储会话内新建独立 Harness conversation、provider 身份和队列，不复制活动任务或审批，计划依 planFork 继承。取消 foreground 不跨后台边界，all 包含 owned 子会话但不跨独立 fork，task 校验所属会话。删除子视图会取消并隐藏该子会话，根会话删除才回收底层存储。 未完成轮次的 `reason` 为原因码，`detail` 保留具体模型错误或重试耗尽原因；`model_error` 等显示失败，只有持久取消 `aborted` 显示已停止。未取消请求收到 provider aborted 按断流预算恢复，真实 Stop 不重试。
- **session 的配置与压缩。** 普通 Agent 与 session 都通过 Durable 阈值/溢出压缩事务在每次模型请求前检查，默认达到窗口的 90% 时先压缩；compact 可在活动任务期间提交并与其协调。运行中不允许通过 CLI 参数切换模型、权限或工作目录，空闲后提交会重建工具和 bridge；fork/子视图在主会话修改这些工作流参数。Core configure 使用版本 CAS，仅切换已注册模型/effort，在下一请求生效，不序列化凭据；提示只记录摘要和版本。Plan 模式及 hostInput 不持有 session lease，审批仍按原流程暂停。
- **持久扩展与任务。** 用 `steamharness.createAgentRegistry()`、`steamharness.defineAgentTask<Input, Checkpoint, Result>()`、`steamharness.defineAgentExtension()` 创建项目 registry，通过 `session.registry` 安装；`steamharness.defineAgentDoc()` 声明同事务业务文档，`steamharness.agentHook(steamharness.AgentToolTask / steamharness.AgentGenerationTask, hooks)` 安装工具或模型 hooks。任务定义必须提供稳定 name/version、initial、各 phase 和 abort；每个 phase 通过 `runtime.commit()` 保存进度或终态，依赖用 waiting/on/policy，定时用 `runtime.sleep(绝对毫秒时间, context)`，将同一时间存入 checkpoint.wakeAt 供侧栏展示。宿主 `task` 命令带 name、严格 JSON input（最多 256 KiB）及可选 background；Date、Map、函数、非有限数等在记录 requestId 前拒绝，receipt 与创建任务原子保存，同 requestId 不重复创建。不要覆盖 `pi.*`、`steamharness.*` 名称或已有工具。registry 热更新采用不可变快照，在途工具/hook 固定实现；定义缺失或不兼容在重新调度/重开时 blocked，重新安装兼容定义后唤醒。
- **授权目录与延迟 MCP。** 显式启用 `session.toolSearch`，目录经 `catalogs: [{ id, tools?, allowedTools?, open }]` 声明；tools 是不含 execute 的工具描述，allowedTools 使用最终 Agent 工具 id。未预声明 schema 时首次搜索才连接并持久化目录；重开旧会话后搜索仍会连接授权目录，发现并保存新增工具。有 schema 时打开会话先保存新工具定义，首次实际调用才连接。open 返回 `{ tools, close? }`，按名称、描述、schema 和 replay 核对每个已有工具的当前描述及首次持久化定义，同时更换宿主和服务描述也不能绕过。仅在授权范围内增加工具可兼容原会话，不使原有工具失效；已有定义漂移、缺失、名称重复或未授权工具均拒绝执行并关闭连接，改变已有定义须创建新会话，暂时连接失败可再次调用重试。`steamharness.createMcpToolCatalog({ definition, allowedTools, descriptors?, connect?, approve? })` 使用原始 MCP 名称白名单；不扫描任意服务或读取外部配置。`createTools` 也可返回 `{ tools, catalogs, close? }`，需要 session.toolSearch；显式工具权限列表仍须声明 tool_search 和目录中的最终工具名称。
- **Code Mode。** `session.codeMode: { memoryLimitBytes?, timeoutMs? }` 显式启用官方 QuickJS，默认关闭；默认 64 MiB/300 秒，上限 256 MiB/300 秒。脚本仅能访问本会话授权工具，不能直接访问 Node、凭据或独立模型；所有嵌套调用仍走 caller、权限、审批、replay 和取消。显式工具权限须包含 codemode。任务树提供脚本及嵌套调用，不改变主回答正文；steamharness 助手不提供 Code Mode 项目配置项；需要此能力时由项目宿主通过 `session.codeMode` 显式启用。
- **执行目标。** `session.environment: { id, label, open(target, context) }` 返回公开 `AgentExecutionEnv`，id/cwd 必须与目标一致，同一持久会话不能更换环境身份。read/write/edit/bash 使用该环境，grep/find/ls 不提供本机回退；文件范围与命令权限由远端环境负责执行。宿主关闭会在 Harness 停止后 cleanup，不提供云沙箱创建服务，凭据只由工厂重建。快照 resources 记录环境、registry、目录、存储及 Code Mode 状态，只供辅助诊断。
- **本地与服务端 Agent 存储。** 从 `steamharness/runtime-storage` 导入 `createLocalRuntimePersistence({ directory })`，将其 `agentStorage(conversationId, sessionKey)` 传给 `createAgent({ storage })`；与 databasePath 互斥。CLI/Studio 默认 Conversation、Workflow、助手历史和 Core Conversation/Usage 使用宿主本地 SQLite，不要求为历史存储登录或联网。云端按需接入 `createServerAgentStorage({ serverUrl, token, workspace, sessionKey })`：token 使用当前账号凭据或取值函数，不进入项目源码、URL 或模型输入；管理员密钥不代表账号。workspace 为 `{ kind: "project", projectId, entryId }`（逐请求校验项目与入口权限），或 `{ kind: "local" | "assistant", projectId, entryId, localKey }`（账号私有空间），也可复用 `{ id }`。显式 Server 仓储使用租约、递增 fence 和稳定请求 ID，断连或续租失败停止执行。
- **轮询会话历史。** 本地 SQLite 仓储的 `listRevisions("conversation")` 返回现存会话的 `key` 和 `revision`。优先用 `readConversationChanges(known)` 获取变化。仓储只提供版本查询时，检测到会话增删或版本变化后再用 `list("conversation")` 读取完整历史。自定义仓储可只实现 `list`。
- **自定义存储与备份。** `storage: { label, open() }` 与 databasePath 互斥，open 返回 `{ storage: AgentStorage, failure?: AbortSignal, release?() }`，工厂负责独占 owner；Harness 先 close，再 release。宿主从 `steamharness/agent` 导入 `exportAgentDatabase({ databasePath, destination })` 与 `importAgentDatabase({ source, databasePath })`，只用于离线 SQLite；先停止并等待 worker，两个函数均获取源与目标的独占 owner 锁，校验 Durable 表结构并用 backup 包含 WAL，目标必须不存在且未被其他 owner 预留，不覆盖会话。它们不是注入的 workflow 全局成员。数据库备份不包含项目工作区文件或凭据。
- **自定义任务的离线取消。** 优先向活动 owner 提交 cancel，执行已注册的 abort。宿主先停止并等待 worker 后，也可调用 `steamharness/agent` 的 `cancelAgentConversation({ agentStoreDir, conversationId, registry })`，传入相同项目定义执行清理；缺少定义的任务仅能终结为 orphaned，不能执行项目清理代码。
- **联网搜索。** `AgentModelAttributes.webSearch` 声明端点能力；为 true 时默认添加 OpenAI Responses `web_search` 或 Anthropic Messages `web_search_20250305`（每次请求最多 5 次）。`AgentRuntimeOptions.webSearch` 与本轮 `AgentInput.webSearch` 为 boolean 开关，本轮优先；false 关闭，未声明能力的自建端点可显式 true，能力 false 或其他协议开启时报 input_validation。OpenAI 须用 `apiKind: "openai-responses"`，Chat Completions 不支持。保留本地工具，搜索由提供方执行，模型自主决定是否调用；摘要请求不启用。不要把 `web_search` 注册为本地 AgentTool。运行时产出 `web_search: { search: { id, status, query?, sources, error? } }` 和 `sources: { sources: { url, title?, citedText? }[] }`；节点显示搜索详情和可点击来源，持久会话在各自 turns[].items 保存投影，提供方原始内容只用于同提供方/模型续聊，不进入输出。关闭下一轮搜索仍保留有效搜索历史。Anthropic pause_turn 最多自动续接 3 次。内置参数表仅包含 steamharness 助手的五个标准字段；高级 argv helper 仍支持 --web-search 的空字符串（自动）、true、false 三态；静态内联 params 的项目可在模型设置 auxiliary 中声明 `{ name: "webSearch", flag: "--web-search", type: "string", control: "select", defaultValue: "", options: [{ value: "", label: "自动" }, { value: "true", label: "开启" }, { value: "false", label: "关闭" }] }`，交由 createAgentProjectInput 解析。
- **自动压缩。** 普通 Agent 与持久会话在每次模型请求前检查上下文，包括同一轮工具执行后的继续请求；默认占用达到模型窗口的 90% 时先压缩较早的历史，再继续运行，`contextWindow` 覆盖值参与判断。事件为 `auto: true`，开始发送 start，成功后发送 end；失败或取消保留原记录，压缩失败会终止本次运行。提供方返回明确超限错误时尝试一次压缩后重试，再次超限直接报错。超限历史分块总结并合并摘要，每次摘要请求预留输出空间，所有调用计入用量。保留最近消息及完整工具调用与结果；剩余单条输入或工具结果仍超限时须缩短该内容。`session.compaction.enabled: false` 关闭自动压缩和溢出恢复，手动压缩仍可用。
- **恢复使用稳定请求身份。** Agent 节点从原 `runId` 派生 requestId，重试与恢复必须沿用原参数、已解析答案和 runId。已提交工具结果不重做；默认 `replay: "never"` 的未知结果工具返回中断错误，只有明确 safe 的工具自动重放。写、编辑和 bash 都为 never；这不提供外部副作用 exactly-once 保证。存储或投影失败终止运行，不能静默丢历史继续。审批等待期间也不能压缩或替换上下文。
- 每轮按 `AgentInput.contextWindow` 或当前模型的默认窗口检查压缩。取消本轮覆盖后恢复模型的默认窗口。已有上下文超过缩小后的窗口时，可以缩短压缩时原样保留的历史，以便先总结旧内容，再发送本轮输入。
- Agent 在运行开始和上下文用量变化时发送 `context_usage`，节点将其转换为 `display: { type: "ring", placement: "composer-right" }` 的标准输出。首次对话无需等待模型响应。标题统一为“上下文窗口”，宿主只消费通用输出协议。程序读取 `contextUsage: { used, total, source? }`，用 `--context-window` 覆盖分母。优先采用最新有效的 `usage.totalTokens`，缺少总数时加总输入、输出、缓存读取和缓存写入。输出已含推理用量。保留上次读数直到有新计数，不叠加工具结果或流式文字的估值。只有缺少有效测量时才估算系统提示、提示段、工具定义和消息。压缩前的旧计数失效。`source` 取 `provider`、`external` 或 `estimate`，旧记录可能省略。计费和请求前的压缩检查独立计算。
- Durable 快照的 `turns[].startedAt` 是输入实际进入执行时的 Unix 毫秒时间，排队期间省略；`endedAt` 来自该轮执行任务的持久结束时间，运行中省略。宿主据此计时，首次打开子会话、刷新及重开均保留打开前的执行时间；跨度包含等待和恢复。字段可选，缺少可靠起止记录时不得从页面打开时间补造历史耗时。
- Durable 快照的 `tasks/history[].startedAt/endedAt` 为持久执行跨度，委派从子输入实际执行时开始，排队不计时；`usage` 是所属子会话树的已提交 `TokenUsageAggregate`，包含失败尝试。`capturedAt` 为 Unix 毫秒快照时间，断线/中断据此固定耗时，旧记录缺少可靠跨度时显示未知。`contexts[].tokenUsage` 汇总当前会话与 owned 子会话树的持久模型/工具用量，包括重试、失败、停止/reset 前的消耗及空闲压缩。每个 owned 子会话只统计一次，独立 fork 分开计费，隐藏子会话不扣减已消耗用量；宿主直接替换完整总量，不再叠加子任务或 owner 的累计事件。CLI Web / Studio 在子任务右侧显示耗时和 Token，用图标/详情保留状态，并在最新回答显示会话总量；项目禁用 Token 展示时隐藏统计。
- Durable 快照的 `turns[].usage` 为该回答轮次已返回的模型用量（标准 `TokenUsageAggregate`），包含工具循环、失败重试与轮内压缩；不得用 owner 工作流跨会话的累计 `token_usage_updated` 或最终报告覆盖回答。继承历史及其他 fork 不重复计入该轮。`contexts[].contextUsage` 提供各会话当前占用，Agent 节点将其转换为同 ID 的标准圆环 `contexts[].outputs`；宿主选择当前打开会话的通用输出覆盖历史值，保证后续轮次、fork、压缩与 reset 后同步。空闲后台压缩的消耗只保留在会话总用量，不回写已完成回答。
- 持久会话的 `turns[].items` 使用 `metadata.partType: "compaction"` 展示压缩。用 `content.auto` 区分自动和手动请求，`metadata.reason` 可为 `threshold` 或 `overflow`。只有摘要写入后才显示成功，`content.summary` 提供摘要。空闲时的压缩显示在上一条回复之后，不能把摘要拼进回答正文。
- 编程式 `AgentRuntime.getContextUsage()` 随时返回当前上下文占用，包含正在流式生成的消息；模型窗口不可用时返回 `undefined`。`updateContextUsage({ used, total })` 提交当前占用的绝对测量值，`used` 必须为非负有限数，`total` 必须为正有限数；运行中的 `context_usage` 立即发送该更新。圆环保留宿主测量值，直到模型报告新用量或压缩后重新校准。`total` 不修改模型配置，模型校准使用本轮 `contextWindow` 或模型窗口。`reset()` 同时清除测量值和恢复记录。独立 transcript 可通过 `steamharness/agent` 的 `estimateAgentContextTokens(messages)` 估算。
- AI 配置、模型和 Effort 放在一个 `kind: "quick"` 的 `fields` 中；Permission 用另一个 Quick。Agent 模式使用 `kind: "mode"` 独立开关，Context window 和工作目录可分别放在有明确标签的 Auxiliary 中。动作入口在 Desktop 上按声明顺序显示，具体形态见 `references/param-panels.md`。
- 直接把 prompt 写成 `/compact` 或 `/summarize`（或传 `compact: true`）会立即总结全部已有上下文，不调用模型生成普通回答；空上下文直接完成。先发送 `compaction` start，成功后发送 end 并持久化摘要，后续回合使用摘要，原对话正文保留。只有非空且正常结束（`stopReason: "stop"`）的摘要才替换 transcript；模型失败、截断或未完成时抛错并保留原始记录，取消以 `execution_aborted` 结束，取消后返回的摘要也不能写入。公开 `compactAgentMessages({ ..., force: true })` 同样总结全部已有消息。自动压缩才保留最近的一段对话：最近的窗口里没有用户轮次时退到最近的 assistant 轮次，最新一条消息永远保留。
- 总结响应的计费用量同样通过 `host.reportUsage` 上报，包括失败或取消响应中的已消耗 token；不能把它当作总结后的上下文大小。直接调用 `compactAgentMessages` 可传 `onUsage(usage)`，在摘要校验前接收模型返回的 pi `Usage`。
- **取消运行会中止本轮**：`context.abortSignal` 一触发就调用 pi 侧的 `agent.abort()`，模型流与正在执行的工具一起停下，本轮以 `execution_aborted` 结束（工作流据此把运行标成 aborted，而不是失败），已经花掉的 token 仍会照常上报。

底层 Agent 选项（Bot 通过 `BotAgentOptions` 暴露受限子集）：`workdir`、`systemPrompt`、`provider`、`model`、`baseUrl`、`apiKind`、`modelAttributes`、`webSearch`、`effort`、`permissionPolicy`、`mode`、`tools`、`toolDefinitions`、`allowedDirectories`、`extraTools`、`createTools`、`createSession`、`session`、`sessionId`、`sessionKey`、`databasePath`、`storage`、`name`、`historyLimit`，以及项目级 `executorName`、`projectName`、`outputItemId`、`params`。

内置工具为 `read`、`write`、`edit`、`bash`、`grep`、`find`、`ls`，以及**只在 plan 模式提供**的 `ask_user`。问答和计划通过 `context.userInput` 暂停，跨进程以原 runId 恢复；工具从原持久意图继续，askResume 回填答案，plan 决定使用稳定续跑身份，旧决定不能批准新 run。文件类工具经 realpath 校验工作区与 allowedDirectories；grep/find 不跟随软链接。bash 以宿主身份执行，不是文件沙箱。工具审批复用 context.toolPermissions，plan 回合才对未自动批准工具提问，build 直接执行，禁用工具仍拒绝。模型用量携带稳定 recordId，Core 原子 upsert，重放不重复累计；上游强杀前未返回的用量须另行对账。

**调用方自带的工具。** 内置的 7 个工具以外，调用方可以按轮注入自己的工具：

- `AgentNodeOptions.createTools(context)` 在每次运行前调用，返回的 `AgentTool[]` 与本轮内置工具合并后交给模型；需要 `NodeContext`（storage、`context.toolPermissions` 等）时使用这个工厂。具有生命周期的资源返回 `{ tools, catalogs?, close?() }`；普通运行在轮末 close，session 模式持续到宿主 lease 释放并关闭 Harness。编程式运行时用 `AgentRuntimeOptions.extraTools` 传静态工具。
- 外部工具在 `executor.tools` 中声明，由 `enabled` 决定是否开放。接入 `context.toolPermissions` 后，本地 Agent 的有效权限为 `auto` 时无需逐工具确认；其他模式仍按 `autoApprove` 和 `approvalMode` 决定是否等待审批。

**自己写的工具长什么样。** 下面这段形状由 `scripts/agent-tool-contract.mjs` 从当前 Core 依赖的 pi agent SDK 类型里生成，`pnpm test` 会校验它和安装的类型一致——所以它不会悄悄过期，你也不该按它在安装包里找那个 SDK 的类型声明：

<!-- agent-tool-contract:begin -->
```ts
// 本段由 scripts/agent-tool-contract.mjs 依据 @earendil-works/pi-agent-core@1.2.0 生成。
// 要改就改脚本里的契约表并运行 `pnpm agent-tool-contract`；手改会在 `pnpm test` 里失败。
interface AgentTool<TParameters = unknown, TDetails = any> {
  /** 工具 id，模型看到的名字；必须与 executor.tools 声明里的 name 逐字一致。 */
  name: string;
  /** 给模型看的一句话：什么时候该用它。 */
  description: string;
  /** 参数 schema：直接写一个 JSON Schema 对象，项目里没有 TypeBox 可用。 */
  parameters: TParameters;
  /** 宿主 UI 里的展示名。 */
  label: string;
  /** structuredContent 的 JSON Schema。 */
  outputSchema?: object;
  /** 执行。失败必须 throw 或设置 isError: true，不要只把错误写进 content。 */
  execute: (toolCallId: string, params: TParameters, signal?: AbortSignal, onUpdate?: (partial: AgentToolResult<TDetails>) => void) => Promise<AgentToolResult<TDetails>>;
  /** 崩溃时结果未知的调用：默认 never，不自动重做；只有可安全重复的操作声明 safe。 */
  replay?: "never" | "safe";
}

interface AgentToolResult<TDetails = any> {
  /** 回给模型的内容块：`{ type: "text", text }`，或给模型看图时的 `{ type: "image", data, mimeType }`（`data` 为 base64）。 */
  content: (TextContent | ImageContent)[];
  /** 给宿主渲染和日志用的结构化细节；模型看不到它。 */
  details: TDetails;
  /** 匹配 outputSchema 的 JSON 结果；与给模型的 content 分开。 */
  structuredContent?: unknown;
  /** 失败时设置 true。 */
  isError?: boolean;
}
```
<!-- agent-tool-contract:end -->

- **`parameters` 直接写 JSON Schema，项目里没有 TypeBox 可用。** `Type` 由 Core 自己解析，`createMcpTools` 内部才用它去包装 MCP 服务的 schema；项目既不需要也拿不到它。schema 里的 `type`、`required`、`properties` 照常生效：参数不合规时 `execute` 根本不会被调用，模型收到的是一条工具错误。
- **`execute` 失败必须 `throw` 或返回 `isError: true`**。只把失败写进 `content` 仍会被当作成功。
- **声明和实现是两处，名字必须对上。** `executor.tools` 里那一项（`{ name, label, description, enabled, autoApprove }`）是宿主的工具面板与审批目录，`createTools` 返回的对象才是真正交给模型的实现；`enabled` 决定是否暴露、`autoApprove` 决定是否自动批准。工具没有出现在 `executor.tools` 里，用户就看不到、也无法授权它。

连接宿主提供的 stdio MCP 服务：

- `steamharness.normalizeMcpServers(servers, options?)`：在启动任何子进程之前校验服务定义——命令必须是绝对路径、`id` 匹配 `^[a-z][a-z0-9-]{0,63}$`、不得重复、`timeout` 落在 1–300 秒，最多 8 个服务。
- `steamharness.connectMcpServer(definition, options?)`：启动一个 stdio MCP 子进程、完成握手并列出它暴露的工具，返回 `{ id, tools, callTool(name, args, signal?), close() }`。
- `await steamharness.createMcpTools({ connection, approve?, createToolId? })`：把连接暴露的每个工具变成一个可交给 agent 的工具。返回 Promise，TypeBox 运行时由 Core 自己解析（`Type` 只在测试里显式传），项目不需要、也没有办法 import 这个 SDK。**工具名默认是 `<服务 id>_<工具名>`**（例如 `workflow-desktop_desktop_state`），与内置 OpenCode 项目一致，所以宿主已经声明的工具目录与权限面板不需要改名；`parameters` 用 `Type.Unsafe(tool.inputSchema)` 包装，服务的 JSON Schema 原样交给模型；工具返回 `isError` 时**抛错**而不是把错误当成正常输出。服务端发布的 schema 会先做形状检查——必须是对象、嵌套不超过 64 层、序列化后不超过 256 KiB——超过就抛错并且**不注册这个工具**：MCP SDK 把 `inputSchema` 当作 `unknown` 交出来，agent SDK 又把它当既成事实收下，深到能压爆栈的 schema 会在注册阶段把进程带走。
- 一个服务的工具总数上限 256，超出的分页在合并前就被拒绝；列目录时游标只在「有进展」时推进，重复游标会以循环为由中止。
- 生命周期是每轮连接、`finally` 关闭。SDK 在 `connectMcpServer` 内部用动态 `import()` 加载，不使用 MCP 的运行时不解析也不加载它。

Bot 使用 `steamharness.defineBot`，参见本节的固定契约。

### 随 Bot 发布只读资料

Agent 和 LLM Bot 从项目根的 `resources/` 发现只读资料。把手册放到 `resources/handbook/`，把普通技能放到 `resources/skills/<名称>/SKILL.md`。显式配置的 `agent.skills.directories` 优先于共享目录。

手册用 `skill({ action: "list", skill: "project-resources" })` 浏览，用 `skill({ action: "read", skill: "project-resources", path: "handbook/faq.md" })` 读取 UTF-8 文本。用 `nextOffset` 继续分页。图片等二进制文件随包分发并列出。Bot 输入框用 `@skill:project-resources` 或 `@skill:<名称>` 选用，项目信息也能预览。运行时按技能选择和工具权限加载。

`steamharness release` 遵循已有发行文件规则，将符合规则的资料收录到发行包根的 `resources/` 并校验文件。内置文件工具保护项目根目录下的 `resources/`，输出应写入工作目录或 Bot 文件区。`bash` 和自定义工具使用各自的权限。

Bot 在 `agent.skills.directories` 声明技能目录，Core 自动注册 skill 工具，并通过 `listLocalProjectSkills` / `readLocalProjectSkill` 提供宿主预览。

**技能按需读取，不注入提示词。** `await steamharness.createSkillTools({ directories, approve? })` 返回一个 `skill` 工具：

- `action: "list"`：按名称排序列出技能名、说明与文件清单；整页 JSON 最多 40000 UTF-8 字节，返回 offset/totalSkills/truncated，有剩余时用 offset=nextOffset 继续列技能。每份技能最多 60 个文件路径，也受字节限制；filesTruncated=true 时用 action=list、skill=准确名称、offset=nextFileOffset 续列文件，再按 nextOffset 继续。说明最多 2000 字符，descriptionTruncated=true 时读取 SKILL.md 获取完整内容。
- `action: "read"`：按页读技能里的一个文件；支持 `offset`（默认 0，UTF-16 字符偏移）与 `limit`（正整数，最多 200000 字符）。返回 `content`、`offset`、`totalChars`、`truncated`；有后续页时返回 `nextOffset`，用它继续相同 skill/path，直到 truncated=false，拼接所有 content。每页序列化 JSON 最多 40000 UTF-8 字节，避免执行层再次截断；若外层仍截断，减小 limit 重读并续读，不能反复请求第一页后停工。`path` 省略时读 `SKILL.md`，只能落在该技能目录内——`..` 越界、绝对路径和指向目录外的软链接都会被拒绝，不存在的文件会点名说是哪一个。

一个技能就是一个含 `SKILL.md` 的目录，名字与描述取它 frontmatter 里的 `name` 与 `description`（没有 frontmatter 就用目录名）。**不要把整份 `SKILL.md` 塞进系统提示词**——它有几十 KB，而大多数轮次用不上；让模型自己 list 再 read 才是这个工具的用意。`directories` 按优先级排序，先出现的目录里的同名技能胜出，所以项目自带的副本会压过随宿主一起发布的那份。需要按名字重跑时用 `steamharness.runSkillAction(directories, args)`。

**带能力的变量只能按名继承。** 宿主用 `allowedInheritedEnvKeys` 列出允许按名继承的变量（凭据、令牌等），服务再用 `inheritEnvironment: [...]` 申请；把这些变量写进 `environment` 会被直接拒绝（`must inherit sensitive environment key "…" by name`），这样值不必出现在可能被记录或提交的配置里。

输出项使用中性 `metadata.kind` 族（`agent-part` 配 `partType: reasoning | text | tool | patch | compaction | retry | plan | file`，以及 `agent-notice`、`agent-error`、`agent-answer`），正文回答仍是平铺的 markdown item，不进入详情块。

重试与续写预算按连续失败计数：完整成功的模型响应（包括正常返回工具调用）后归零，后续失败从 `Retry 1 / 10` 重新开始；输出上限的独立 2 次预算也在成功后重置。部分正文、推理片段及未完成运行的进程恢复不重置预算。重试输出项 ID 与显示编号独立，编号重复仍保留每条历史记录。

没有 HTTP 状态的 `upstream_error`、服务暂时不可用和 `ECONNRESET` 等连接失败（包括 HTTP 200 SSE 的 error / response.failed）也使用这套重试预算；普通请求、持久会话、自动与手动压缩统一识别。原始原因保留，已有正文续接，已提交工具结果不重做。上游包装中的鉴权、参数、配额和上下文超限错误不因此获得暂态重试。

模型调用边界统一处理同步创建异常、流迭代与终态 result 异常、摘要请求拒绝和延迟响应取回拒绝；暂态网络码及明确的 HTTP 408/409/429/5xx 进入原有预算，嵌套 cause 只提取错误文本、code 和状态，不序列化请求/响应/请求头。手动 `/compact` 与 `compactAgentMessages` 的摘要请求也最多重试 10 次（`retryDelayMs` 默认 500 毫秒，单次退避最多 8 秒），每次尝试上报用量；自动压缩交给持久调度器，避免嵌套重试。延迟取回失败按 Generation 策略重试，可能重新发起模型请求。存储、用量或观察回调故障直接报告，失败摘要不替换历史，已完成工具不重放。

`retry` 事件的 `kind` 和重试输出的 `content.kind` 区分请求失败 `dropped`、配置复核 `configuration`、宿主恢复 `recovery`、输出上限 `length`、工具调用补全 `lost-call`。限流等待时间已知时，事件和输出内容可带 `retryAt`（Unix 毫秒），表示最早重试时间。只对仍在等待的当前尝试显示倒计时，不从尝试次数推算。CLI Web / Studio 显示请求重试与配置复核，其余内部续写静默进行，记录保留在 Trace 与导出中。主动 Stop 不自动恢复，宿主恢复不重置连接预算。

**一轮的正文写在它被说出的位置。** 会话运行时，两条活动行之间的每段文字是一条独立的 `partType: text` 行：模型先说一句再调用工具时，那句话停在那次调用的上方，而不是被并进末尾的整段回答里。宿主驱动的运行（OpenAI/Responses 适配器）不走这条路——它把整轮文本流进项目声明的那个 `agent-answer` 条目，因为适配器是**按 id 读回响应正文**的，那个条目必须是完整文本、不能只是片段；因此同一轮在两种运行里产出的行不同，但文字完全一致。

**输出项按「结束顺序」排列。** payload 里每一项的位置取自它*结束*的那一刻，而不是开始的那一刻：推理与文字都是攒够一段才落行的——推理在下一次活动开始时被冲出来，文字在被打断时结束——按开始位置排会读成前后颠倒。宿主按 payload 顺序渲染即可，那就是模型实际的执行顺序。

依赖：`@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai` 由 `steamharness` 直接依赖，宿主侧安装 `steamharness` 即可，项目不需要单独声明。

普通本机编码 read 可读取 8 MiB 之后的行；长单行和原始文本用 byteOffset=nextByteOffset（UTF-8 字节偏移）续读，省略行 offset/limit。配置 session.environment 时字节读取仍通过该环境执行，适用于没有 bash 的只读子代理。grep/find/ls 用 offset=nextOffset 续列；长匹配行是预览，用 read 获取全文。shell 截断会明确标记并保留超时或取消说明；完整日志重定向到文件后读取，预取消的命令不会启动。

长子代理结果返回 taskId 与 JSON 分页，用 subagent 的 resultTaskId=taskId、resultOffset=nextOffset、resultHash 读取同一委派，省略 task/background/model；不会重复启动子任务。失败的前台子任务返回 isError=true，后台失败明确通知父会话。

## 工作流能力工具

Kanban 页面可注册 `window.steamHarnessKanban.methods.register({ name, description, inputSchema, readOnly? }, handler)`，返回注销函数。handler 的参数是 JSON 对象及 `{ signal: AbortSignal, configuration, presentation }`，返回 JSON 或 Promise；schema 是发现元数据，业务参数由 handler 校验。每页最多 32 个方法，名称匹配 `^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$`，描述最多 2,000 字符，schema 最多 8,192 字符；输入、结果和目录最多 65,536 JSON 字符、32 层深度。注销、关闭、刷新、取消和超时终止等待，handler 应在写入前检查 signal；配置 ID 变化清空注册，页面需重新注册。没有任意脚本执行或全局函数调用入口。

`steamharness-kanban_kanban_methods` 用 `{ action: "list" }` 返回当前项目已挂载预览的 `instances`，包含 `instanceId`、`configurationId`、`configurationName`、`location`、`presentation`、`ready`、`methods`；然后用 `{ action: "invoke", instanceId, configurationId, method, args }` 调用该实例。主区、Dock 和对话卡片不能互相替代；关闭或切换后旧实例明确失败。每页最多 4 个并发调用，15 秒超时，超时可能已有副作用，不能自动重试相对缩放/平移或写入。Desktop 仅为当前本地 Kanban 目标和启用的工具策略注入认证回环桥及 `STEAMHARNESS_DEVELOPER_ASSISTANT_KANBAN_METHODS_ENABLED=1`；独立 CLI、Server 和托管 Web 不会暴露此 capability。Server 的页面注册 API 本身不会建立远程 Agent 连接。

steamharness 助手使用当前宿主提供的 `workflow-studio_get_kanban_diagnostics`。工具参数 `input` 是 JSON 字符串：先用 `{ projectDir, entryId }` 读取已打开的本地预览，返回配置、代次、实例和最近请求的安全摘要；再用 `{ projectDir, entryId, call: { instanceId, configurationId, method, args } }` 查询页面明确声明 `readOnly: true` 的方法。配置切换、刷新或关闭使旧实例失效；不自动打开预览或改写数据。`available: false` 表示没有已打开的匹配宿主，空 `instances` 表示没有可查询的页面。

Core 提供「工作流能力」工具，把宿主配置和 Conversation 资源卡片接到项目。每个能力只描述一次（一份 JSON Schema 加一个执行函数），再渲染成 agent 原生工具和 MCP 服务端。两边看到的工具名、描述和参数 schema 一致。

| 能力 | MCP 服务 id | 工具 id（**保持不变，宿主按它授权、审批与恢复**） |
| --- | --- | --- |
| Kanban 页面方法 | `steamharness-kanban` | `steamharness-kanban_kanban_methods` |
| Conversation 资源卡片 | `workflow-ui` | `workflow-ui_present_card` |

- `await steamharness.createProjectCapabilityTools({ context, approve? })`：返回可以交给 agent 的原生工具（放在 `extraTools` 或 `createTools` 里）。
- `await steamharness.createProjectCapabilityServer(toolId, { context, approve? })`：取其中一个能力的 MCP 服务端，自己 `connect(transport)`；工具 id 未知时抛错。
- `await steamharness.runProjectCapabilityAction(toolId, context, args)`：按工具 id 直接执行一个动作。**审批恢复要用它**——暂停的那一轮已经结束，调用只能按宿主批准的那个 id 重新寻址，不能靠当初建它的闭包。
- `steamharness.listProjectCapabilityToolIds()`：列出这一轮会出现的工具 id。
- `steamharness.isProjectCapabilityAvailable(toolId)`：这个能力在**当前进程**里能不能干活。宿主配置与 Kanban 页面方法随宿主桥环境变化；Kanban 另需宿主明确启用。工具不可用时不应暴露给模型。`Capability.run(context, args, signal?)` 可接收 Agent/MCP 的调用取消信号；Kanban 通道将其传递到页面 handler。

在 `executor.tools` 中声明 MCP 工具的 ID，用 `enabled` 决定是否开放。把 `approve` 接到 `steamharness.createToolApprovalGate().approve(...)`，即可使用相同的审批规则：本地 Agent 的有效权限为 `auto` 时不逐次确认，其他模式遵守工具声明。

宿主配置只在宿主注入回环桥时可用：`STEAMHARNESS_DEVELOPER_ASSISTANT_HOST_BRIDGE_URL` 与 `STEAMHARNESS_DEVELOPER_ASSISTANT_HOST_BRIDGE_TOKEN` 必须同时存在，且地址必须是不带凭据的 `http://127.0.0.1` 回环地址，否则这一项不暴露（`isAvailable` 返回 `false`，不会抛错打断其它能力；真正调用时才抛出说明地址不合法）。

`workflow-ui_present_card` 用 `action: "upsert" | "remove"` 和稳定 `cardId` 向 Conversation 宿主发送卡片命令。remove 只接受 `cardId`；upsert 还需 `kind`（`project`、`browser`、`file`、`kanban`）及目标 `target`。`pinned` 是当前客户端按会话保存的固定状态，显式的 Agent 固定命令可覆盖用户上次的固定选择。顶层 `preview: boolean` 用于 `kanban`、`project` 或 `browser` 卡片，控制右上预览是否直接展开。`target.source: "current"` 在 steamharness 助手中指其当前操作的项目。浏览器仅 HTTP(S)，文件卡片使用 `target: { source: "current", filePath: "README.md" }`，路径必须是项目内相对路径。



预览指定命名配置时，先用 Studio Control `get_configurations` 读取，再用 `target.configurationId` 创建卡片；不切换宿主当前配置。省略 ID 时使用打开预览时的活动配置。配置删除后报告不可用。临时覆盖用 `kanban.mode: "preview"`，保存用 `manage_configurations`，显式指定 storage、projectDir 或 projectId/target、配置 ID 及 revision。旧 host_project_configuration 和卡片 save 模式已移除。

## Registry 调试

```ts
export const executor = steamharness.defineExecutor<Input, OutputPayload>({
  projectType: "workflow",
  defaultEntrypoint: "main",
  entrypoints: [
    steamharness.defineEntrypoint<Input, OutputPayload>({
      id: "main",
      title: "完整流程",
      workflow: exampleProject,
      registry: [
        {
          name: "output",
          node: outputNode,
          stream: true,
          metadata: { type: "output", title: "Output", version: "1.0.0" },
          createInput({ args }) {
            return parseInput(args);
          },
        },
      ],
      createInput({ args }) {
        return parseInput(args);
      },
    }),
  ],
});
```

- Registry 必须是静态数组字面量。
- 只有 stream node 才使用 `stream: true`。
- Metadata 保持轻量：`type`、`title` 和 `version`。

## 运行时配置与外部调用

Workflow 代码用 `steamharness.getConfig(name)` 读取运行时配置。值来源取决于 workflow 运行位置：

- Terminal：workflow `.env`，然后是 process env。
- Desktop：已保存的项目环境值。
- Server 仅保存项目与数据，不提供项目运行环境变量。

非 LLM 外部系统用 `steamharness.getConfig` 读取值并直接调用外部服务：

```ts
const response = await fetch("https://api.example.com/run", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${steamharness.getConfig("EXAMPLE_API_KEY") ?? ""}`,
  },
  body: JSON.stringify({ input }),
});
```

需要 npm SDK 时，将 SDK 声明到项目 package；业务字段加入 `configuration.json` 并在 README 说明，实际密钥在配置面板填写，不写入源码。

## Package

生成器分别解析 SDK 和 CLI 的精确版本：SDK 检出使用自身 `package.json` 与相邻 CLI 包的版本，安装到宿主时使用宿主的依赖声明并解析本地 link/file 引用。缺失、包名不匹配或非精确版本会报错，不依赖示例工程，也不使用宿主产品版本代替依赖版本。

steamharness.json 注册聚合入口，Core/CLI 依赖使用仓库指定精确版本。入口类型与 executor 一致；configuration 和代码路径相对 root。发行前静态检查每个入口，构建所有 Kanban 产物。凭据、历史及个人配置不进入发行包。

## CLI 面

`steamharness check/structure/run/json/web <聚合目录> --entry <entryId>` 选择注册入口，省略使用 defaultEntry。Workflow 内部操作另外使用 `--entrypoint <entrypointId>`。MCP 同样携带 entryId。

外层 `steamharness` 命令由 Desktop、workspace 或 server tooling 提供，项目只声明精确版本依赖，不生成自己的包装脚本。

**本地项目命令**（`<dir>` 缺省为当前目录）：

| 命令 | 用途 |
| --- | --- |
| `steamharness structure <dir> --entry <entryId>` | 静态结构与违规检查；Workflow/Conversation/Kanban 都支持。 |
| `steamharness json <dir> --entry <entryId> --entrypoint <id> -- [args]` | 用 JSON report 运行一次，不渲染用户可见输出。Kanban 拒绝。 |
| `steamharness run <dir> -- [args]` | 真实运行并渲染 output items。Kanban 拒绝。 |
| `steamharness resolve-params <dir>` | 单独调用入口的 `resolveParams`，用于调试参数联动。 |
| `steamharness mcp` | 把本地项目能力暴露成 stdio MCP server。 |


**workspace 子命令**（连接 SteamHarness Server 时）：

`login`、`logout`、`status`、`health`、`pack`、`upload`、`preparation`、`download`、`publish`、`versions`、`file-upload`、`file-download`、`file-delete`。常用 flag：`--path <dir>`、`--create`、`--no-wait`、`--group-id <id>`。项目端点：`/api/projects/<id>/package|publish|versions|source-files|source-archive`。

## 验证

至少运行：

```bash
steamharness structure .
steamharness json . --entrypoint main -- [...args]
```

用户可见输出重要时再运行：

```bash
steamharness run . -- [...args]
```

### 版本化分享配置

configuration.json v2 字段支持 sharing: {publish?, includeValue?, editable?} 和 JSON Pointer paths: Record<string, rule>。默认发布字段、允许个人修改、不携带值；defaultValue 同样过滤。JSON 对象逐路径检查实际变化，数组整体处理。只有项目维护者及以上或管理员能在线保存 publication.save 草稿，选择配置集与默认配置；发布校验源码摘要和草稿版本，冻结模板及附件。get_configurations 返回 fieldCapabilities，preview:true 返回接收者预览。个人导入、重命名和自定义字段不能覆盖锁定值或作者定义。SDK getConfig/context.config 保持冻结快照，已验证模板和附件缓存到源码之外，升级只保留仍允许的个人值，Workflow 恢复沿用原快照。


### 按项目角色限制命名配置

`configuration.json` v2 可声明 `profilePolicy: {version:1, defaultProfileKey, manageMinimumRole, profiles:[{key,name,minimumRole,fixedValues,description?,tags?}]}`，角色为 guest/developer/maintainer/owner，默认 profile 必须 guest。稳定 key、固定字段、权限与标签由源码维护，个人元数据、导入和旧逐轮参数不能放宽。访客仅见可访问的基础配置，只可编辑开放值；开发者可管理继承基础 profile 的个人配置。响应含集合 `capabilities` 和每配置 `configurationCapabilities`；steamharness 助手应先查能力，不能伪造角色。官方模板 v3 冻结此策略，旧宿主必须拒绝。

`steamharness.getProjectConfiguration()` 返回本轮冻结的 `ProjectConfigurationSnapshot | undefined`，受限快照包含 `profileKey`、`profilePolicyVersion:1` 和宿主认证的 `accessSubject`。代码仍用 getConfig/context.config 读值；业务项目应检查宿主支持策略并拒绝输入中的模式覆盖。快照及持久恢复在发送、队列启动、恢复和工具执行前重新验证账号与在线角色。断网或退出登录仅有 Ask，不能继续历史 Build 任务，不清除历史对话与个人值。本地受限配置按应用、Server、账号隔离，同账号多窗口共享；只读参数发现复用缓存，不能把历史快照当作授权。

显式传入和恢复的运行快照继续校验官方模板的字段及 JSON 子路径锁定；等待任务保留原已验证模板和值，恢复与工具执行仍须满足当前角色、固定模式和源码系统 AI 限制。源码系统 AI 限制与快照取更严格的规则，不能通过删除或放宽 `agentModelPolicy` 绕过。非模板管理者的 v2 Server 配置默认使用最新已发布模板，不因可读源码草稿而开放未发布字段；角色配置需要先发布模板。


### 用户模型设置

Studio 将内置／自定义模型分组显示：宿主自动完整加载内置目录，无需添加；内置名称由目录提供，可手动刷新，账号变化清除旧目录，普通刷新失败保留列表。开源 Studio 只有自定义模型，通过居中弹窗添加／编辑。自定义模型最多 100 条，内置目录不受该数量限制，所有条目 ID 必须唯一。

默认 `createAgentProjectParams()` 与 steamharness 助手自动继承同一份契约，提供 `id:"model", summary:["model"]` 与 `id:"effort", summary:["effort"]` 两个 Quick 分组。模型菜单按来源分组，底部“添加模型”打开用户设置；effort 独立选择，不改变模型。自定义项目可继续组合任意合法 Quick 字段。

`UserSettings.agent.models` 是有序的 `UserAgentModel` 列表，公共字段为 `id/name/model`；系统项保存 `{source:"system",credentialId}`，三方项保存 `{source:"third-party",apiKind,baseUrl,apiKey}`。注入时校验、复制并冻结。默认和 `modelSource:"user-settings"` 按宿主能力选源：Studio 提供列表（空数组也算），只用设置模型，项目配置隐藏 AI；独立 CLI Web 省略此属性，自动退化为项目模型。`modelSource:"project"` 始终只用项目模型，添加保留系统／第三方两种来源。不合并或引用设置与项目模型；system-only 限制及显式 endpoint/models/resolvedModel 语义保持。

给项目档位配置系统 AI 时，Studio Control 的 `get_configurations` 普通查询可加 `includeModelCatalog:true`。使用目标聚合项目与 `entryId`，从返回的 `systemModelCatalog.entries` 选择订阅及模型；订阅项 `id` 对应配置的 `credentialId`，模型子项 `id` 对应 `model`。只把引用追加到目标档位的 `STEAMHARNESS_AGENT_MODELS`，用 `manage_configurations` 按 `revision` 保存并读回。不要从其它项目复制模型配置；目录不提供 API Key。

`createAgentProjectParams()` 与 `{modelSource:"user-settings"}` 生成 `userSetting:{key:"agent.model",mode:"default"}`；Studio 保留绑定及空覆盖标记，添加模型打开设置；CLI Web 回退时显示项目控件并打开项目配置。显式 `{modelSource:"project"}` 始终使用项目控件。参数列表、默认值、配置字段及实际请求使用同一来源。模型 ID `inherit` 是普通 ID。直接 Agent 将连接与继承权限冻结到同一创建快照；新任务采用新设置。项目的 `allowThirdParty:false` 同时约束两种模式。

模型字段使用 `mode:"fixed"` 时先展示只读模型列表，再通过“添加模型”修改用户默认值；`mode:"default"` 允许选择项目覆盖。权限字段的 fixed 入口仍直接打开权限设置。

缓存连接时，三方模型仍保留开发者 `modelAttributes` 默认值；系统模型的 `webSearch` 能力以目录为准，不能通过本轮属性覆盖放开。

## 命名多 Agent 与持久工作队列

在 `session.subagents.definitions` 中由项目代码声明角色；同一父会话下的工作项使用独立子会话，通过 Pi Durable 的任务检查点和 FIFO 队列共享并发槽位。单个 Agent 内的工具继续按原顺序执行。队列每次重新检查槽位时会释放上一轮未命中的任务等待，避免长批次积累订阅。

```ts
const session = {
  subagents: {
    tools: ["read", "grep", "write"],
    maxAgents: 3,
    definitions: [
      { id: "researcher", description: "Research one source", systemPrompt: "Research the assigned source and return evidence.",
        tools: ["read", "grep"], maxConcurrency: 3 },
      { id: "writer", description: "Verify and save one draft", systemPrompt: "Save the assigned draft and verify the result.",
        tools: ["read", "write"], maxConcurrency: 1 },
    ],
  },
};
```

省略 `maxAgents` 默认同一父会话最多执行 3 个子 Agent，其余为 queued，不启动子模型；结束后按 FIFO 自动补位。命名、匿名和业务批量委派共用槽位。`maxAgents: null` 显式取消总上限；角色 `maxConcurrency: null` 只取消角色上限，总上限仍有效。省略角色上限时沿用会话上限；工作重试预算独立，写入一致性由事务、锁和幂等回执维护。

`AgentDefinition` 还接受可选 `model: { provider, modelId }`、`effort`；省略时继承父会话。模型覆盖必须在 `subagents.models` 白名单内。角色提示替换项目协调者提示，平台规则继续生效；工具取父授权、总白名单、角色快照与当前配置的交集。恢复后再次检查权限，子 Agent 不能委派。

有界工作重试由项目代码设置 `subagents.retry: { maxAttempts: 3, delayMs: 1000 }`，角色可用同名 `retry` 覆盖。次数包含首次，范围 1–10；省略策略不自动重试，delayMs 范围 0–60000，指数退避不超过 60 秒。原任务和原来的子会话复用已提交上下文，attempt 与错误历史持久保存；最终只回传一次结果。恢复不重置预算，当前上限收紧仍有效，主动取消不重试。模型请求重试与工作重试分别计数；达到工作上限后必须停止，管理 retry 不能绕过上限，不生成通过新 workId 或新批次无限重试的协调者逻辑。

角色或项目调用 `enqueueAgentWork(s)` 的工作项可设置 `requireProgress: true`，要求 `AgentWorkProgressDoc.total > 0`、`completed >= total` 且 `error` 为空才算成功。工具用 `retryable: false` 暂停未知付费请求、未知写入或索引待修复等不能安全重试的工作；核对完成后才清空错误并设 true。请求确定未发出的工具故障（如媒体下载 HTTP 403）可设 `retryable: true`，允许下一次工作修复输入；权限拒绝、无效凭据、费用不足、取消和未知副作用仍是重试屏障。自动重试只补未完成工作，不能重放已完成的副作用。

项目可在 `configuration.json` 声明 `{ "name": "SUBAGENT_MODEL", "type": "string", "control": "agent-model", "defaultValue": "" }`，并设置 `subagents.modelConfiguration: "SUBAGENT_MODEL"`。单选复用当前配置的 `STEAMHARNESS_AGENT_MODELS`；空值恢复角色默认模型，未指定角色模型时跟随主模型；非空值为一个稳定模型条目 ID，统一覆盖新建命名与匿名子任务，不改变主模型。Studio 使用设置主模型时仍保留项目模型列表供子 Agent 选择。移除或未授权的模型明确报错，不静默回退；系统 AI 限制继续生效。连接与凭据独立，effort 按实际模型能力收紧。修改从下一次执行新建子任务生效，已有子会话保留创建模型，恢复使用原快照。代码也可直接提供 `subagents.model: { provider, modelId }`，必须在已注册的 `subagents.models` 白名单中；若同时配置字段，字段优先，空值清除统一覆盖。不生成多个子模型选择器或多选字段。

`AgentSessionCommand` 的 `type: "subagent"` 支持以下 action，所有命令均携带稳定 `requestId`：

| action | 参数和结果 |
| --- | --- |
| `spawn` | `agentId`、`workId`、`prompt`，可选 `label`、JSON `metadata`、`background`、`reportToParent`。相同 workId 复用任务，冲突载荷拒绝。 |
| `list` | 列出当前父会话工作项。 |
| `get` / `wait` | `taskId`；查询或等待结果，等待不阻塞停止命令。 |
| `send` | `taskId`、`prompt`，可选 `mode: "steer" | "followUp"`。检查工作项上的 `messageDelivery`：`accepted` 表示已送达；`not_running` 附带 `nextAction: "wait" | "get" | "retry"`，命令回执为 `settled`，不报工具错误、不重启任务。批次 ID 使用项目批次工具管理。 |
| `stop` | `taskId`；只取消该工作项及其执行树，不自动重试。 |
| `retry` | `taskId`；为失败或取消项新建关联 attempt，保留原历史，从最新已提交上下文继续。所属批次已停止时须先恢复批次。 |

回执和快照的 `agents` 提供 `taskId`、`workId`、`agentId`、`status`（含 `queued`）、`attempt`、`retryOf`、`childConversationId`、`metadata`、`progress`、`error` 和 `result`。Tasks 复用这些字段展示角色、素材、阶段和完成数，打开子会话、停止或重试均走 Core 控制通道。业务任务历史保留，内部 Pi 步骤只保留最近 200 项。

委派任务的 `tasks/history[].childConversationId` 同时覆盖匿名和命名子 Agent，子会话创建后提供，完成和重开后保留；已删除子会话省略。CLI Web 对话在回复状态旁显示子 Agent 数量和就地执行详情，主回复结束后仍可查看并打开子会话；按当前 conversationId 统计，排除工具包装任务和独立 fork。

原匿名 `subagent({ task, background?, model? })` 与历史任务继续可用；命名工具调用使用 `{ action: "spawn", agentId, workId, task, background: true }`，管理 action 使用 taskId。工具的后台结果默认回传；命令或业务任务可用 `reportToParent: false` 自行消费回执。

显式 `action` 优先选择命名管理操作，忽略模型附带的匿名结果分页字段；命名角色仍不能通过工具参数覆盖模型。

业务 durable task 或 native tool 可在事务中调用公开 `steamharness.enqueueAgentWork(tx, registry, input, options)` / `steamharness.enqueueAgentWorks(tx, registry, inputs, options)`，与工具和宿主共用管理服务。批量派发使用后者（每批 1–1000 项），完成全部表读取后再创建任务；Pi 事务首次表写入后不能继续读表，不能循环调用单项 API。使用任务 ownership 可让批次停止级联取消所有等待和运行项。

后台业务报告使用 `steamharness.submitAgentNotification(tx, parentConversationId, { key, requestId, content, kind?, data? })`，也从 `steamharness/agent` 导出。在业务回执事务内、完成其他表读取后调用，返回 `{ submissionId, status: "placed" | "queued" | "deferred" | "duplicate" }`。

key 标识批次/状态流，requestId 标识事件，均最多 256 字符，必须使用重建任务后仍稳定的业务身份；content 为非空文本，最多 100000 字符。kind 不得使用 pi. 前缀，data 是可选 JSON 元数据。同身份不同内容拒绝；同 key 的未消费进度合并为最新一条。

父轮次失败、停止或空闲且仍有待处理输入时仅保存结果，明确继续后带入上下文；重开不重置失败预算。通知不显示为用户发言、不释放暂停的用户队列，不使用普通 conversation.submit 为每条进度开启新轮次。

前台委派完成会直接继续等待它的工具轮次；后台工作已单独回传结果时不再添加队列空闲唤醒。未单独报告的后台队列清空后仍发送内部通知，相关 sleep 可提前结束。

运行配置授权持续拒绝保留 `turns[].reason: "configuration_error"`；配置校验重试使用 `retry.kind: "configuration"`，连续拒绝耗尽后同一输入不再取得新预算。模型与宿主执行错误分别保留 `model_error`、`execution_error`，detail 保留原原因。

Native tool 用 `steamharness.readAgentWorkContext(api, ctx)` 获取获授权的角色、workId、attempt、父会话与 metadata。进度保存在会话级 family 文档，结束后仍可读取：`tx.doc(steamharness.AgentWorkProgressDoc, parentConversationId, String(taskId), null)`，更新 `completed`、`total`、`phase` 及可选 JSON `data`。非空 `error` 表示业务核验失败；重试成功时清空它，不能把仅结束模型输出视为业务完成。Bot 中使用 `context.entries.workflow(id)` 获取目标，等待持久任务时传 `run.wait({ signal: ctx.abortSignal })`，取消等待不等于停止任务。

重试不能证明外部副作用失败。付费请求或写入结果未知时，先读取服务状态或业务回执；保留稳定业务 ID、草稿和阶段检查点，索引冲突仅重试索引阶段，不重放已提交正文。


### 按授权配置创建会话

`agent.createSession(context, input)` 根据已授权配置和准备后的输入创建 session；Bot 自动提供 durable 与 recovery，项目仅配置角色、native tools 和任务 registry。

`createAgentSessionHost(scopeId, { resume: true, interrupt: true })` 先取消旧执行树与未消费输入，再接受明确的新命令，保留业务文档检查点。`steamharness.AgentSessionLifecycleDoc.interrupted` 仅在这次取消期间为 true，可供项目 task 的 abort 将批次标为中断。CLI Web / Studio 重新打开尚有业务任务的会话时暂停任务及用户待发队列；下次明确输入先完成中断清理，批次仍需项目显式恢复。内部 worker 意外重启保留原恢复机制。普通无业务任务会话继续按检查点恢复。

- **运行历史仓储。** 默认 `createLocalRuntimePersistence({ directory })` 提供 list(kind)、acquire(scope,onLost)、agentStorage、agentSessions、exportSession、importSession、deleteSession、close；history kind 为 conversation/run/workflow/state，带 revision 与消息、队列、事件和值子记录，删除保留墓碑。本地使用 SQLite 事务与按会话独占文件锁，进程退出自动释放；可信宿主可通过 storage.local.runtimePersistence 或 storage.server.runtimePersistence 注入仓储。显式云端使用 `createServerRuntimePersistence({serverUrl,token,workspace,resolveProject:true})`，仍逐次鉴权并在撤权/租约失效时停止，不静默换后端。测试可显式用 createMemoryRuntimePersistence。按需备份用 `copyRuntimePersistence({ source, target })`，宿主可后台执行并报告失败；源会话须空闲，目标为空，不阻塞本地写入；这是一次性快照复制，不是连续同步，不复制附件和工作区文件。CLI/Studio 不为历史持久化要求联网。
- **本地对话增量存储。** 宿主可用 `readConversationChanges(known)` 按会话键和版本读取 changed、drafts、removed。租约的 `writeConversationDraft(key, revision, draft)` 只更新已有草稿，`writeConversation(record, traces)` 同时提交显示摘要与按稳定 messageId 追加的原始事件，两者都返回新 revision。journaled 为 true 时按需用 `readConversationEvents(key, revision, messageId)` 读取完整追踪。备份用 list("conversation") 或 copyRuntimePersistence。不要把显示摘要当成完整记录写回，也不要直接操作宿主 SQLite。
- **运行存储快照。** 从 steamharness/agent 导入 exportAgentSession({persistence,conversationId}) / importAgentSession({persistence,conversationId,sessionKey,snapshot})，格式为 steamharness.agent-session version 1，保留 commit 顺序、文档历史、ID watermark；活动源 owner 可只读导出，导入要求新会话。forkStoredAgentConversation、isolateStoredAgentConversation、cancelStoredAgentConversation、deleteStoredAgentConversation 替代默认宿主的文件路径助手，不加载模型或迁移旧文件；源活动时 fork 命令仍交给 owner。文件与附件独立保存和备份。

## 本地 Bot 入口控制

Bot 需要处理独立于源码的本机文件夹时，把 `folderContext: true` 放在 Bot 的入口声明中。独立子入口在子目录清单声明此字段。宿主通过 `runLocalProjectWithReport({ folderContext: { directory, projectId?, permissionCeiling? } })` 提供已解析的本机绝对目录；项目在 `prepareInput(input, context)` 或节点中读取 `context.folderContext?.directory`。该字段可缺省，普通启动须保留原行为。不要从聊天参数接受目标目录，不要用 `process.cwd()` 代表它。

Core 将该目录设为 Bot 内置工具的工作目录。项目显式权限优先，未设置或 `inherit` 时使用宿主用户设置。`permissionCeiling` 超限时拒绝执行，不是沙箱，也不能限制自定义工具。

在本地 CLI Web 或 Studio 的 Workflow、Agent Bot 或 LLM Bot 中，用 `context.entries.bot(entryId)` 获取同项目 Bot。卡片显示在当前 Workflow 运行结果或 Bot 回复中，点击才打开原会话。

```ts
const bot = context.entries.bot("reviewer");
const result = await bot.ask("独立检查这份文案");
await context.ui.present(result);
const chat = await bot.open({ conversationId: "task-001" });
try {
  const receipt = await chat.send("继续审阅第二稿");
  await context.ui.present(receipt);
  // 保存 receipt 的 conversationId、requestId。后续用 await bot.reconnect(receipt) 取回句柄。
} finally { chat.dispose(); }
```

`ask()` 默认独立会话，指定 `conversationId` 则续聊。`chat.subscribe()` 订阅会话，`receipt.subscribe()` 只看本轮。`receipt.wait()` 返回 `status`、`text` 和回执 ID；遇到 `waiting_for_input` 或 `paused` 先返回，待用户在目标会话处理后再查。`receipt.stop()` 只停止本轮；`chat.stop()` 停止会话。禁止读取 IM 历史、修改权限、代用户批准或循环调用。

用顶层 `tools` 声明策略，再在 `llm.createTools` 或 `agent.createTools` 返回 `bot.tools({ review: { action: "ask", description: "审阅文案", present: true } })`。只把 `text` 交给模型，目标入口、会话及 `ask` 或 `send` 由代码绑定。

`chat.send(text, { requestId })` 在输入持久化后返回回执，不等模型完成。`accepted` 或 `queued` 都不表示任务成功。相同会话内同一请求 ID 只能用于相同内容。保存回执的两个 ID，在后续 Workflow 中用 `const task = await bot.reconnect(receipt)` 和 `await task.snapshot()` 查询，不要重新发送。暂停的队列由 `chat.queue.run()` 恢复。

Workflow 从用户输入恢复时，同一次运行按原顺序执行的 Bot 调用会复用自动生成的 ID。跨运行或分支顺序可能改变时，给同一业务步骤指定稳定的 `conversationId` 和 `requestId`。不要把调用顺序当作业务身份。需要重开后手动恢复时声明 `conversation.recovery: { enabled: true, startup: "manual" }`。

`context.entries.caller` 是可信直接调用来源 `{ entryId, conversationId?, runId? }`；由宿主或 Core 设置，不从业务参数读取。Bot 身份应从此来源及受控会话关联识别。调用保留用户、项目、权限和取消信号，并再次验证目标授权。单独命令运行或 Server 静态预览没有执行宿主，返回 `ENTRY_RUNTIME_UNAVAILABLE`；Server 不执行项目代码。

## 独立项目依赖

在调用方根 `steamharness.json` 声明 `"imports": { "inventory": { "entries": { "stock": { "type": "workflow", "allow": ["call"] } } } }`。在提供方根清单声明 `"exports": { "entries": { "stock": { "type": "workflow", "allow": ["call"] } } }`。导出的入口必须实际注册，且纳入发行包。不要记录具体副本、路径、凭据或授权。

Bot 可声明 `ask`、`send`、`read`、`stop`、`manage`、`mount`；Workflow 可声明 `call`、`start`、`read`、`stop`、`mount`；Kanban 可声明 `call`、`instances`、`invoke`、`mount`。只选需要的动作。导出看板的 `call` 还需声明 `businessMethods`。跨项目通过 `entries.project(alias)` 获取已绑定客户端。用 `mount(container,{mode:"preview"})` 展示只读内容。声明、导出、授权都需要 `mount`。它不包含 `read`、`readAllHistory`、发送消息或批准工具的权限。

`ask`、`send` 仅返回本次回复或回执。`read` 默认只读当前绑定的历史。只有用户明确需要查看目标副本的其他记录时，才在 Bot 或 Workflow 的 `read` 之外声明 `readAllHistory`。双方都要声明，用户还须在 Studio 单独打开开关。其他历史只读，不含 IM、草稿、附件或跟踪；不得替用户授权或审批工具。

用 `const project = entries.project(alias)` 选择依赖。`entries` 来自 `context.entries` 或 `window.steamHarnessKanban.entries`。`project.list()` 返回声明的 `entryId`、`type` 和 `allow`。`project.workflow("stock").call("lookup", { sku: "A-17" })` 需要执行宿主确认绑定、导出和授权。`PROJECT_DEPENDENCY_UNBOUND` 时停止调用，不查找其他项目或退回本地同名入口。

## 调用聚合内 Workflow 与订阅会话

在本地 CLI Web 或 Studio 中，页面通过 `window.steamHarnessKanban.entries.workflow("api").call("state", { payload: {} })` 调用同项目 Workflow 的操作。使用声明的参数名，不拼接命令行。页面不能指定用户或项目身份。

同项目看板互调使用 `const board = window.steamHarnessKanban.entries.kanban("tasks")`。在目标看板入口声明 `"businessMethods": { "tasks.list": { "entryId": "api", "entrypointId": "list" } }`，并将 Workflow `api` 一同打包。`await board.call("tasks.list", {})` 不要求打开目标页面，不创建运行历史。

在本地 CLI Web 或 Studio 的 Workflow 中，用 `const board = context.entries.kanban("tasks")`。`await board.call("tasks.list", { team: "QA" }, { signal })` 按目标声明传参。请映射到另一个 Workflow，避免循环。`await context.ui.present(board, { preview: true })` 把只读预览放进运行结果。点击标题才打开真实看板。

`await board.instances()` 只列出可操作的页面，用户选定后再调用 `await board.invoke(selected, "focusTask", { id })`。遇到 `KANBAN_METHOD_INSTANCE_UNAVAILABLE` 请用户重新选择，不自动打开或切到另一个页面。Workflow 不调用 `mount()`，只读预览和独立单次执行没有本地看板宿主。

Agent Bot 和 LLM Bot 在本地交互式对话中用 `const board = context.entries.kanban("tasks")`。`await board.call("tasks.list", {})` 读取业务结果；`await context.ui.present(board, { title: "本周迭代" })` 在当前回复直接预览看板。可以传 `params:{team:"QA"}`，看板在启动时以及 `steamharness:kanban-presentation-change` 事件中通过 `getPresentation().params` 读取。不要写入配置或传凭据。同一回复的 `cardId` 可更新。用户点击标题打开看板，预览只读。用 `await board.instances()` 列出真实页面，再用 `await board.invoke(selected, "focusTask", { id })` 控制用户选中的页面。刷新、关闭或切换配置后重新选择，不自动重放写操作。

工具名和权限在 Bot 顶层 `tools` 明确声明，`agent.createTools` 或 `llm.createTools` 返回 `board.tools({ list_tasks: "tasks.list", focus_task: { method: "focusTask", instance: selected } })`。没有选定页面时省略 `focus_task`。参数 Schema 来自 Workflow 操作和页面注册的方法。Bot 不调用 `mount()`；IM 托管对话和 Server 静态预览不提供该调用通道。

只有看板页面可以嵌入另一个看板。给容器设置高度，调用 `const view = await board.mount(container, { signal })` 后使用 `await view.invoke("focusTask", { id })` 操作该实例通过 `methods.register()` 注册的方法。用 `await view.dispose()` 等待清理，或在组件卸载时中止信号。没有实例时 `instances()` 返回空列表；刷新、关闭或配置更改后需重新获取实例。禁止循环嵌入。Server 静态预览和资源卡片不提供这组操作。

`await window.steamHarnessKanban.entries.list()` 直接读取本地聚合入口目录，返回 `entryId`、`name`、`type` 和 `status`。可以先显示本地 Conversation，再后台读取已保存的 Bot 档案。入口存在不代表档案或执行权限已经就绪；加载失败时保留本地列表及重试指引。

用 `const bot = window.steamHarnessKanban.entries.bot(entryId)` 选择入口，`await bot.list()` 查询当前账号、项目和 Bot 共享的本地历史，不含 IM 托管会话。`const client = await bot.open({ conversationId, draft, locale, signal })` 连接同一原生控制器，参数均可省略，不传会话 ID 时新建会话。

`await bot.ask(text)` 等待一次回复。`const receipt = await client.send(text, { requestId })` 返回回执，`await receipt.wait()` 按请求等待。`await bot.reconnect(receipt)` 只读取已有请求。遇到 `waiting_for_input` 请用户在对应的原生会话确认。使用 `submit` 转交消息时，目标 Workflow 要声明 JSON 格式的 `payload` 参数，并由业务层管理投递回执。

原生聊天优先使用 `const view = await client.mount(container, { mode: "conversation" })`，容器应有明确高度。`await view.setMode("workspace")` 展开原生工作区和历史侧栏。纯 API 模式无需挂载。Vue 和 React 用容器引用挂载，通过 `AbortController` 在组件卸载时取消连接，避免异步挂载泄漏。`view.dispose()` 只卸载界面；`client.dispose()` 同时释放连接和订阅，不停止已提交的任务。

通过 `client` 调用 `create()`、`select(id)`、`rename(title)`、`pin(pinned)`、`delete()`、`setDraft(text)`、`setParams(params)`、`send(text, options)`、`stop()`、`retry(messageId)`、`trace(messageId)` 和 `logs(messageId)`。`client.queue` 提供 `edit(id)`、`cancelEdit()`、`remove(id)`、`promote(id)`、`reorder(ids)` 与 `run()`。`send` 接受 `requestId`、`params`、`mode` 或 `editingQueueId`，返回 `{ requestId, status }`。

发送需要先经过业务 Workflow 时，可传 `submit: { entryId: "api", entrypointId: "message-send", payload: { workspaceId, threadId } }`。宿主在 payload 上追加可信目标 `conversationId` 和本次 `text`、`params`、`requestId`，调用 Workflow 后读取 `{ data: { errCode: 0, errMessage: "", data: [{ id, conversationId }] } }` 中的持久回执；`id` 必须与提交给 Conversation 的请求 ID 相同。原生 UI 用它关联乐观消息，避免重复显示。队列编辑、审批及停止继续使用同一原生 Controller；业务 Workflow 应对账这些原生操作。

项目可以给嵌入界面提供自定义 `@` 内容和展示插槽。例如，由项目把 Bot 成员转换为提及选项，并在业务 Workflow 中解析目标：

```ts
const client = await window.steamHarnessKanban.entries.bot("assistant").open({
  conversationId: "room-assistant",
  submit: { entryId: "api", entrypointId: "message-send", payload: { roomId } },
});
const view = await client.mount(container, {
  ui: {
    presentation: "composer",
    placeholder: "发送消息，@ 选择参与者",
    mentions: [{ kind: "bot", label: "Bot", items: [
      { value: "researcher", label: "研究员", description: "查证信息" },
    ] }],
  },
  slots: { header: participantsElement, transcript: messagesElement, footer: statusElement },
  onSubmission: event => updateSubmission(event), // sending / accepted / failed
  onSubmitted: ({ requestId, receiptId }) => recordReceipt(requestId, receiptId),
});
await view.update({ presentation: "composer", mentions: updatedGroups });
// 离开页面时调用 client.dispose()。
```

选择选项只插入并高亮 `@bot:researcher`，发送时才调用业务 Workflow。`kind` 是项目自己的命名空间，不能覆盖 `skill`、`file` 或 `entry`；最多 16 组、每组 200 项。名称与说明作为纯文本展示。`view.update(ui)` 替换全部 UI 配置并保留输入、草稿与原生会话；成员变化后应及时更新。内置技能、文件与项目入口菜单在嵌入模式也可使用，文件仍仅显示文件名，悬停查看完整路径。

原生已发送消息按 `ui.mentions` 中的 `kind`、`value` 查找 `label`，例如把 `@bot:executor` 显示为 `@执行员`；找不到时保留原文。显示名更新后，历史消息随之刷新，存储内容、提交和路由仍使用稳定标识。代码块、链接和工具原始数据保持原文。

项目可为历史成员保留名称，并设置 `suggest: false`，让该条目不出现在 `@` 菜单中。该字段仅控制菜单候选，不授予成员或执行权限；普通候选省略该字段或设为 `true`。

默认 `presentation: "conversation"` 保留完整原生消息区。`"composer"` 隐藏原生消息区，由 `slots.transcript` 展示项目消息；原生输入区按内容自适应高度，`@` 菜单在其上方展开。

三个可选插槽均为 Kanban 文档中的 DOM 节点，不会把 HTML 或执行函数传入原生沙箱。项目自行订阅消息、停止任务和管理队列。遇到审批请求时，切回原生消息区供用户处理。`onSubmitted` 表示已取得持久回执，不代表模型已完成回复。

在 Studio 中，嵌入会话的正文与代码复制按钮、选中后复制及右键复制，均通过宿主剪贴板完成。复制和编辑命令传给当前聚焦的项目或会话文档，选中内容在打开菜单后仍可使用。拖选按钮或链接中的文字不会触发导航，未提交的输入保留。

复制不经过业务 Workflow，也不触发模型运行；执行连接暂时断开时，已加载内容仍可发起复制。浏览器模式沿浏览器的复制能力处理，复制失败会显示提示。项目与会话 iframe 继续使用原有沙箱。

### 在回复中展示业务卡片

保留原生消息区时，可用 `ui.messageCards` 将业务记录放在对应的 Bot 回复下方。卡片的 `requestId` 使用聚合会话快照中该轮消息的 `requestId`；提交 Workflow 返回的持久回执 `id` 也可作为这个标识。没有匹配回复的卡片不会显示。

```ts
await view.update({
  presentation: "conversation",
  messageCards: [{
    id: "delivery-1", requestId: "parent-request",
    title: "发送给研究员", text: "请核对这段说明。", icon: "bot",
    status: { label: "已发送", tone: "success" },
  }],
});
```

卡片随消息滚动；更新正文和状态保留消息节点、草稿和原生执行历史。项目可把正文更新为运行状态、结果摘要或失败原因。卡片只展示纯文本，不执行 HTML 或脚本，也不写入模型上下文。`view.update(ui)` 替换全部 UI 配置，需要保留提及菜单时应同时传入 `mentions`。

需要点击操作时，给卡片添加 `action: { label: "查看协作对话" }`，并在挂载时提供回调：

```ts
const view = await client.mount(container, {
  onMessageCardAction: ({ id, requestId }) => openBusinessRecord(id, requestId),
});
```

`openBusinessRecord` 是项目自己的页面切换函数。回调只接收当前视图中仍有效的卡片 `id` 和关联 `requestId`，项目按已有授权记录决定打开哪条会话。

卡片不接受 URL、HTML 或可执行动作；移除卡片、切换配置或释放视图后，旧点击不会触发回调。`action.label` 为按钮的无障碍名称，最多 200 个字符。

每个视图最多 100 张卡片，`id` 必须唯一；`id`、`requestId` 和标题各最多 200 个字符，正文最多 4000 个字符，状态标签最多 60 个字符。`icon` 可选 `bot`、`message` 或 `send`，`iconColor` 仅接受六位十六进制颜色。状态 `tone` 可选 `neutral`、`info`、`success`、`warning` 或 `danger`。

`onSubmission` 提供同一 `requestId` 的 `sending`、`accepted`、`failed` 生命周期；`sending` 只表示本地正在提交，不能显示为投递成功。`accepted.result` 是当前用户经授权的 submit Workflow 返回数据，可直接更新业务消息和订阅目标会话，避免串行等待全量重读；仍需按请求 ID 与持久记录对账。失败后可由用户调用 `view.retry(requestId)`，复用原生提交身份与参数，保留当前草稿；不会自动重放。完整原生消息区继续负责自身的即时消息展示。

业务 Workflow 可以返回其它目标会话的持久回执，例如在当前话题中定向触发另一位参与者。宿主确认回执后释放本地提交状态；跨目标回复由项目消息区订阅展示。成员资格、权限、幂等、目标会话隔离和投递状态由业务 Workflow 校验，提及菜单本身不授予执行权限。


原生界面在独立的 `allow-scripts` 沙箱中运行，不接收宿主登录令牌。每个 Kanban 宿主最多同时打开八个 Bot 客户端。配置、身份或预览变化时释放旧客户端。审批、授权和敏感输入必须由用户通过可信原生界面完成，Kanban 脚本不能代办。资源卡片和 Server 预览只读。


Workflow 调用独立使用 120 秒 Bridge 时限；Conversation 的提交、恢复队列、确认输入和停止 IPC 同样允许最多 120 秒，普通只读 IPC 保持 15 秒。回执不等待模型完成，耗时模型工作由持久队列异步执行。超时可能已有副作用，页面应保留请求 ID 并查询回执，不自动重放写入。

Bridge 仅将白名单错误码映射为固定提示，不向页面暴露文件路径或任意异常文本。

`client.snapshot()` 同步读取当前状态副本。`client.subscribe(listener, onError)` 立即传入当前快照，随后推送流式输出、队列、审批和运行状态，返回取消订阅的函数。重连只刷新状态，不重放写入。按 `requestId` 匹配回复，不要轮询最后一条消息。

Server 静态预览对这些执行操作返回 `409` 和安全代码 `ENTRY_RUNTIME_UNAVAILABLE`，页面应提示使用本地 CLI Web / Studio。对话中的只读资源预览保持原数据访问边界。

### 聚合产物目录

entryId 不得使用 steamharness、cache、reports、release、tmp 或 Windows 设备名 con、prn、aux、nul、com1–com9、lpt1–lpt9。显式入口路径位于 dist 时必须使用当前源码根的 build/<entryId>/，不得进入其他入口输出。workspace pack 的名称必须是单个可移植目录名，源码位置通过 --path 指定；失败和成功仅清理本次临时目录。workspace download 与上传共用入口产物校验，拒绝缺失入口、运行数据和未登记的 dist 文件，验证通过后才创建目标项目目录。

所有可重建产物统一写入聚合项目根的 `dist/`，子入口不得另建产物根：

| 内容 | 路径 |
| --- | --- |
| 根入口编译和静态页面 | `dist/steamharness/build/<entryId>/` |
| 子入口编译和静态页面 | `dist/steamharness/entries/<encodeURIComponent(entry.root)>/build/<entryId>/` |
| 工具缓存、测试报告和打包文件 | `dist/steamharness/cache/`、`dist/steamharness/reports/`、`dist/steamharness/release/` |

子入口使用完整 `entry.root` 的 URL 编码，例如 `apps/board` 对应 `apps%2Fboard`。每个构建器只清理自己的子目录，不能清空整个 `dist/`。源码和配置保留在源码目录，根 `.gitignore` 忽略 `/dist/`。

会话和检查点按账号、项目和入口保存，不能写入源码目录或 `dist/`。普通本地入口的运行数据位于 `~/.steamharness/accounts/<account-key>/projects/<projectId>/entries/<entryId>/runtime/`。CLI Web 不接受 `--data-dir`。重新构建 `dist/` 不会删除运行数据；新布局不读取或迁移旧目录。受保护的凭据仍由宿主管理。

Kanban entry 相对聚合根；Workflow/Conversation entry 相对 entry.root。

## 项目发行

使用 `steamharness release .` 生成 `dist/steamharness/release/project/`；通过根清单 `release.entries`、`entryOverrides`、`build`、`files` 和 `externals` 控制发行内容。裁剪能力时拆分模块依赖并使用发行专用入口；配置 profile 白名单不能代替代码裁剪。发行包保留明文项目、入口摘要和配置定义；`structure.json` v2 使用 `brotli-base64` 编码内部结构，宿主统一解码且不回退旧格式，其余 JSON 单行压缩。文件清单验证覆盖压缩后的内容，排除源码、source map、凭据及运行数据。`run/json/web --release` 使用固定构建快照；发行与开发运行数据在宿主/用户目录分开保存。上传 `--mode auto|source|release`，auto 检测发行结果并自动重建，不得失败后回退上传源码。Studio 源码项目只展示本地版本，发行安装启用升级检查且固定 Steam 模式。

Bot 的 `conversation.collapseIntermediate` 默认 true：成功后收起中间过程，保留最终答案；false 保留过程。它只控制呈现，不删除历史或改变输出。输入钩子可能在宿主恢复时重新调用，应保持幂等；完成通知按稳定 requestId 去重。

本地 Bot 的有效权限为「自动批准」时，所有已启用的工具直接执行。在其他权限模式下，需要在 Build 中也逐次确认的操作可声明 `tools[].approvalMode: "always"` 与 `autoApprove: false`；允许免确认的查询可设 `autoApprove: true`。自动批准不代替用户回答 `ask_user` 或确认计划。交互式 Agent Bot 等待用户确认后才在同一会话中切换到 Build 并执行计划。

`collapseIntermediate` 是会话展示字段，控制完成后是否折叠中间过程。

## 本地 Workflow 资源读取

Workflow entrypoint 可声明静态 `readOnly: true`，类型为可选 boolean，默认 false。可信宿主的 runLocalProjectWithReport({ readOnly: true }) 在执行前核对实际定义，并传递限制至嵌套入口；不允许修改 Bot 会话。这是作者对代码行为的声明，不是文件系统沙箱。

对话中的同项目 Kanban 只读预览允许 entries.list 和对已声明 readOnly 操作的 call，不接受写操作。

## 本地 Workflow 长期监听与输出分页

长期监听使用 output node 的异步生成器和 `runStreamNode`，每条记录发送独立的 `output_item_start`，手动停止响应 `context.abortSignal` 并在 `finally` 释放进程和监听器。可用节点的 `accumulateChunk` 保留有限最终快照；所有原始 chunk 仍需发送给宿主，不得丢弃实时输出。

CLI Web 与 Studio 的 Workflow 结果按 `OutputItem` 每页 100 条展示。本地宿主通过运行历史的增量日志保存全部输出，并按页读取。业务项目继续使用标准输出协议与 `context.files.createFile` 保存截图，不读取宿主 SQLite 或自行实现历史存储。

`steamharness/runtime-storage` 的本地仓储可选提供 `readRunOutputPage(runId, page?, pageSize?)`、`readRunOutputDetails(runId)`、`readRunOutputReferences(runId)`，对应租约提供 `appendRunOutput(runId, { events?, items?, files? })`。读页返回 `runId/items/files/total/page/pageSize/revision`，页码从 1 开始，省略取最新页，每页 1–100 条。追加须持有运行所属 scope 的有效租约；更新已有 item ID 保持顺序，最终局部快照不得截断历史，删除和备份包含完整日志。

终端流式输出会立即显示 `output_item_start.item.content` 的初始内容，后续 delta 继续追加，不能只输出标题后等待最终报告。

## 结构化活动记录（CLI Web / Studio）

业务事件可使用 `contentType: "json"`、`collapsed: false`、`metadata: { kind: "activity-record" }`。content 为 `{ version: 1, kind: "snapshot" | "click" | "input", timestamp, title, fields?: [{ label, value }], summary?, text?, preview?, imageFileId? }`。完整文字保存在 text，preview 用于简短预览，图片使用 context.files 创建后的附件 ID；正文按纯文本渲染，不传 HTML。宿主分卡展示、延迟加载图片，并保留已展开记录。普通说明和 AI 主回答继续采用 inline markdown/text，不改为事件卡。

Workflow 最新页在新增输出及图片高度变化时跟随底部；用户上翻或阅读详情时暂停，恢复到底部或点击最新操作后继续。项目不得通过消息或脚本强制滚动宿主页面。

## Kanban 的后台 Workflow 与分页结果

通过 `const workflow = window.steamHarnessKanban.entries.workflow(entryId)` 获取同一项目内的 Workflow。`workflow.call(operation, params)` 直接返回业务结果，不写运行历史。`const run = await workflow.start(operation, params, { requestId, title })` 在持久化后返回句柄。第三个参数可省略；重复启动使用相同请求 ID 和参数。

`workflow.mount(container)` 显示原生工作区，`workflow.mount(container, { mode: "run", runId: run.id })` 只显示指定运行。容器应有明确高度。`view.dispose()` 卸载界面，`run.dispose()` 释放监听，两者都不会停止运行。只需要调用时省略挂载。

`run.snapshot()` 异步读摘要；`run.subscribe(listener, onError)` 返回取消订阅函数。`run.wait({ signal })` 在任务结束后返回摘要及最新页 `output`，取消等待不停止任务。`waiting_for_input` 只返回摘要，交给用户在原生界面处理。`run.page({page})` 每页 100 条，省略参数取最新页。`run.stop()` 只停止本次运行。`run.readImage(fileId)` 返回 mimeType 和 buffer，上限 10 MiB。

刷新时先用 `workflow.list({offset,limit})` 获取 runs、total、activeRunId、nextOffset，再用 `workflow.open(runId)` 连接已有运行，不重复启动。limit 为 1–100。选旧页保持页码，按 revision 和请求代次忽略旧响应。图片按需读取并释放 Blob URL。不直接读取宿主 SQLite 或复制历史。Server 静态预览不执行本地 Workflow。


画面回看使用 `run.timeline({ from?, to?, at?, limit?, position?, direction? })`，复用本地 SQLite 输出日志，不另存历史。`from/to/at` 是 Unix 毫秒时间戳；不传范围读取整次运行，不传定位选中最新事件。返回 `run/runId/total/revision/bounds/from/to/frames/buckets/selection`。`limit` 为 1–48，默认 16；最多返回该数量的抽样截图元数据、80 个活动区间，以及一个完整选中 item 和最多九条附近事件摘要。`selection.point` 包含 `id/position/timestamp/kind/title/imageFileId?/fields`；`selection.frame` 是附近截图的定位信息。缩略图和附近事件没有完整 OCR 正文，图片仍走 `run.readImage`。

时间轴只投影 `metadata.kind: "activity-record"`、`content.version: 1` 且带有效时间戳的 snapshot/click/input 输出。同一时间按稳定输出位置排序，支持混合秒与毫秒精度及延迟事件。传入 `selection.point.position` 可保持选中事件，附带 `direction: "previous" | "next"` 可跳转相邻图片。请求范围为空档时不得伪造连续记录。拖动暂停实时跟随，保留当前位置并提示新增记录；异步响应须校验运行及请求序号，缩略图缓存和读取队列须有上限。存储未实现时间轴时明确失败，不全量载入历史来模拟。

## Kanban Web 应用宿主合同

入口可选 `webApp: { service: string; permissions?: ["microphone"] }`，仅 Kanban 接受。service 匹配 `/^[a-z][a-z0-9.-]{0,99}$/`；拒绝其它字段、重复权限和摄像头权限。完整静态产物仍随入口打包，不使用远程 iframe。

支持该协议的 CLI 在 ready 中返回 `webAppProtocolVersion: 1`。宿主扩展按 `projectId + entryId + service` 注册唯一提供器，使用当前连接和 AbortSignal 换取专用会话。可信 stdio 的 `web-apps` 消息按 entryId 传递 `{ service, apiBaseUrl, bootstrap, accountUrl?, login? }`；来源不能是项目声明。API 目标必须是 HTTPS 或 loopback HTTP 的固定 `/api`，不携带 cookie、不跟随重定向。

支持命名配置切换的 CLI 还返回 `webAppConfigurationProtocolVersion: 1` 和按 entryId 索引的 `webAppConfigurations`。每个快照是 `{ id, name, params }`，提供器通过请求中的 `configuration` 读取；旧 CLI 可省略该字段。选中配置或有效值变化时，CLI 先关闭旧代理，再通过可信 stdout 发送 `{ type: "web-app-configuration", entryId, configuration }`。Studio 取消旧授权并以新快照调用提供器（`interactive: false`），拒绝迟到的旧会话。后台检查不得打开授权页面。提供器必须校验服务地址和账号所属的 issuer，不能把宿主凭据发送到配置指定的其他账号服务。

支持手动登录的 CLI 还返回 `webAppLoginProtocolVersion: 1`。提供器可返回 `login: { kind: "studio" | "external", serverUrl, environment? }` 与 `bootstrap: null`，展示账号作用域与登录入口。此时代理不开放 API 或 WebSocket。只有用户点击后才发送带当前配置快照的 `web-app-login` 事件，宿主校验入口与配置仍有效，再以 `interactive: true` 调用提供器。未登录时请求可省略 `connection`，并以 `serverUrl` 提供宿主账号服务地址；不允许后台授权。

页面获得 `window.steamHarnessWebApp = { protocolVersion: 1, managed: true, apiBase, session, accountUrl?, login?, requestLogin(), nonce }`。`session` 对应 scoped bootstrap，缺少提供器时为 null；宿主长期 token 不进入页面。只在内存使用会话，通过 apiBase 访问 API、上传、签名文件与 WebSocket。登录按钮调用 `requestLogin(): Promise<void>`，仅通知宿主发起登录，不返回长期凭据；取消后仍可重试。页面可向 parent 发送 `{ type: "steamharness:web-app-account", nonce }`，由宿主按固定 accountUrl 打开账号中心；项目不能指定目标 URL。

每个 Web 应用具有独立 loopback origin；显式声明麦克风才启用浏览器 Permissions-Policy 和 iframe 权限，系统授权仍由用户完成。取消、关闭、账号或 Server 变更必须撤销专用会话并关闭旧代理和 socket，忽略迟到的授权结果。Server Web 静态预览不支持此协议，需要本地宿主及提供器。
