# Workflow → Kanban

安装支持 `context.entries.kanban()` 的本地 Core、CLI 和项目依赖。运行 `pnpm dev`，或运行 `pnpm build` 后在 Studio 打开 `summary`。不需要模型。

1. 运行 **Sprint overview**。默认查询 QA 的两项任务。结果卡片预览整个看板，预览不会出现在可操作的页面列表里。
2. 点击卡片标题打开看板。再从右侧工具栏打开独立标签，对照两个页面标题旁的 `@` 编号。再运行 **Sprint overview** 会列出当前页面编号。
3. 新建运行，选择 **Focus task**，在 **Page code** 填入一个完整的 `@` 编号。运行后，只有该页面会选中 `QA-06`。刷新或关闭页面后，旧编号失效。

`steamharness.json` 将 `tasks.list` 映射到 `api.ts` 的只读操作。`index.ts` 调用这个方法并展示卡片。`board.js` 注册 `focusTask`，只在选定页面上执行。

## Try it in English

Install matching local Core and CLI builds and the project dependencies. Run `pnpm dev`, or run `pnpm build` and open `summary` in Studio. No model is required.

1. Run **Sprint overview** to get the two QA tasks. The card previews the entire board. The preview does not count as an open page.
2. Click the title to open the board on the right. Open a separate tab from its toolbar for a second instance. Each page has its own `@` code next to the title. Run **Sprint overview** again to list both codes.
3. Start a new run and choose **Focus task**. Enter one complete `@` code in **Page code**. Only that page selects `QA-06`. Reloading or closing it invalidates the code.

`steamharness.json` maps `tasks.list` to a read-only operation in `api.ts`. `index.ts` calls the operation and presents the card. `board.js` registers `focusTask` on the page.
