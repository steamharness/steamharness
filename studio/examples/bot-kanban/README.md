# Bot → Kanban

在本目录安装支持 `context.entries.kanban()` 的 Core 和 CLI，运行 `pnpm build`，在 Studio 打开 `assistant`。也可以运行 `pnpm dev`。使用支持工具调用的模型，首次使用按宿主提示授权。

1. 发送「筛选本周 QA 的任务」。即使看板没有打开，Bot 也能读取任务。回复中会直接显示只读看板。
2. 点击卡片标题打开真实看板。再次点击会回到同一实例。需要第二个实例时，从右侧工具栏打开独立标签。发送「列出看板页面」，对照看板标题旁的 `@` 编号选择页面。
3. 发送「@编号 定位 QA-06」，把 `@编号` 换成实际编号。若出现审批，确认后检查只有所选页面发生变化。刷新或关闭页面后重新列举。

`index.ts` 在 `prepareInput` 里查询数据并展示卡片，`llm.createTools` 只向模型提供已声明的方法。`api.ts` 提供只读数据，`board.js` 注册页面方法。`steamharness.json` 负责将 `tasks.list` 映射到 `api` 的 `list` 操作。

## Try it

Install Core and CLI builds that support `context.entries.kanban()`. Run `pnpm build` and open `assistant` in Studio, or run `pnpm dev`. Choose a model with tool support and grant the required host permissions.

Ask for this week's QA tasks. The inline preview does not create a controllable page. Click the title to open a real board, then ask for the open page codes. Send `@code focus QA-06` with one of those codes. After any required approval, only the selected page changes. Ask for new codes after a refresh.
