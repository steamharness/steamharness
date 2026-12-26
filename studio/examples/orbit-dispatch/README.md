# 星港调度台 · Orbit Dispatch

在一艘虚构货船上试用九种入口互调。选一个目的地和货重，比较不同入口怎样查泊位、算航程、询问领航员。整个示例是**一个项目**，每种类型有两个独立入口。

## 在 Studio 中运行

1. 使用支持 `entries` 的本地 SteamHarness Studio。项目跟随 Studio 的 Core 和 CLI，无需单独安装依赖。从 Git 检出后，在本目录执行 `node build.mjs` 生成两个看板。已构建的副本可以跳过这一步。
2. 将本目录作为一个项目导入 Studio，打开「调度台 · 九种互调」(`main`)。首次打开会自动查询一次泊位并挂载星图，不调用模型。静态预览无法执行互调。
3. 选择「绯砂星」和 16 t，点「运行本地 4 项」。C-12 泊位每次限重 12 吨，因此需要 2 个航次。航程计算应返回单程 13.5 小时，去程共消耗 70 单位燃料。
4. 在 Studio 设置中选好模型，按宿主提示授权后，点「运行全部 9 项」。涉及 Bot 的 5 项会请求 6 次模型回复，其中船长和领航员在 Bot → Bot 中各回复一次。模型服务可能计费。只想试一条路径时，选中格子再点「运行此项」。
5. 选中完成的格子，展开「查看回执」或打开原生运行、会话、星图。Workflow 和 Bot 的结果里会直接出现图鉴、子任务或领航员的回答。点预览标题可在右侧对照原记录，也可以点顶部箭头两侧的入口名切换。切换记录不会重新执行任务。

更改目的地或货重会清空矩阵并重新查询泊位。原生运行和会话仍保留在对应入口的历史中。「停止」会停止后续调度，并向正在等待的任务发送停止请求。已完成的操作不会回滚。

## 代码在哪里

行是实际调用方，列是目标。调度台触发后两行时先启动对应的 Workflow 或 Bot，再由它自己的 `context.entries` 调用目标。

| 调用方 ↓ / 目标 → | Kanban · atlas | Workflow · navigation | Bot · pilot |
| --- | --- | --- | --- |
| [Kanban · main](calls.js) | 查询泊位并定位星图 | 计算航时 | 询问装载 |
| [Workflow · planner](planner.ts) | 核对限重 | 编制航程 | 生成简报 |
| [Bot · captain](captain.ts) | 查阅星图 | 复核油耗 | 会商方案 |

- [项目声明](steamharness.json) 将 `atlas` 的业务方法 `ports.lookup` 映射到 [navigation](navigation.ts) 的只读操作 `lookup`。业务查询无需打开页面，也不增加运行记录。[星图](atlas.js) 的 `focusPort` 只改变指定页面的选中项。
- [共同的调用代码](dispatch.ts) 展示 `call`、`start`、`ask` 及 `context.ui.present`。任务等待完成后才计为成功。船长在 `prepareInput` 中按明确指令执行调用，再让模型概括返回值。
- 单独打开 `captain`，试发 `@atlas EMB 16t`、`@navigation EMB 16t` 或 `@pilot EMB 16t`。其他消息不会触发调度。目的地代码见 [ports.js](ports.js)，货重为 1–40 的整数。

在已构建 Core、CLI 并准备好 Playwright 的源码仓中，从 `studio` 目录运行 `npm run test:orbit-dispatch-ui`。测试使用本地模型替身和独立临时数据，经过真实 CLI Web、Core 执行器和原生视图。可用 `STEAMHARNESS_TEST_CHROMIUM` 指定 Chromium，用 `STEAMHARNESS_TEST_PROJECT` 指定解包后的项目目录。

## Run in English

This single project uses a fictional cargo flight to demonstrate all nine caller–target pairs. It follows the local Studio runtime and has no dependencies to install.

1. Use SteamHarness Studio with `entries` support. For a fresh checkout, run `node build.mjs` in this directory to build the two boards. Skip this step for a prebuilt copy.
2. Import the directory as one project and open **Dispatch console** (`main`). It looks up a berth and mounts the atlas without contacting a model. Static previews cannot run entries.
3. Select **Ember** and **16 t**, then choose **Run 4 local**. Berth C-12 takes 12 t per trip. Expect two trips, 13.5 hours per outbound leg and 70 fuel units in total.
4. To include Bots, choose a model in Studio settings and grant access when prompted. **Run all 9** requests six model replies across five routes. The captain and pilot each reply once in Bot → Bot. Usage charges may apply. To try just one route, select its cell and choose **Run this route**.
5. Inspect the receipt or open the native run, chat or atlas. The Workflow and Bot rows show an inline atlas, child run or pilot reply. Click its title to inspect the original record on the right, or switch entries at the top. Neither action repeats the job.

Changing the destination or payload resets the grid and looks up the berth again. Saved runs and chats stay in their own entries. **Stop** skips the remaining routes and requests cancellation of the active job. Completed operations remain in effect.

Rows identify the caller. Columns target the atlas, navigation calculator and pilot. The console starts the [planner](planner.ts) or [captain](captain.ts) to run the other two rows. Both use their own `context.entries` in [dispatch.ts](dispatch.ts). The [manifest](steamharness.json) maps `ports.lookup` to the read-only [lookup operation](navigation.ts), which works without an open page or a saved run. The [focusPort page method](atlas.js) affects only its mounted instance.

In the captain chat, try `@atlas EMB 16t`, `@navigation EMB 16t` or `@pilot EMB 16t`. Only complete commands trigger dispatch before the captain summarizes the result. Use a [port code](ports.js) and a whole number from 1 to 40.

For the headless test, build Core and CLI, prepare Playwright and run `npm run test:orbit-dispatch-ui` from `studio`. It runs the real CLI Web and Core with an offline model fixture and isolated storage. Set `STEAMHARNESS_TEST_CHROMIUM` to a Chromium executable or `STEAMHARNESS_TEST_PROJECT` to an extracted project directory.
