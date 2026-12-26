# Kanban → Kanban

在这个目录安装项目依赖，使用支持 `entries.kanban()` 的本地 Core 和 CLI。运行 `pnpm build` 后在 Studio 中打开 `main`，或运行 `pnpm dev` 启动 CLI Web。示例使用本地任务数据，不需要模型或账号。

1. **单看板**：选一条任务并点击「定位」，或点击任务卡，再用指针按钮读取选中项。
2. **对照**：选择 A 或 B，定位另一条任务。两个实例读取相同的数据，各自保留选中项。
3. **只读预览**：用 `params` 提供本次任务列表。这个预览不会出现在可操作的实例中。
4. **API**：卸载这两个实例，直接查询任务列表。独立打开的 `tasks` 标签不受影响。

`main.js` 是调用方。`steamharness.json` 将 `tasks.list` 映射到 `index.ts` 中 `api` 的 `list` 操作。`tasks.js` 只在页面上注册 `focusTask` 和 `selection`。Vue 和 React 的挂载、取消示例位于 `adapters/`。

## Run the example

Install dependencies here with local Core and CLI builds that support `entries.kanban()`. Run `pnpm build` and open `main` in Studio, or run `pnpm dev` for CLI Web. The data is local. No model or account is needed.

Use **Board** to focus a task and read the selection. In **Compare**, choose A or B and change one selection without moving the other. **Preview** shows the supplied task list without registering a page instance. **API** disposes both embedded views before calling `tasks.list`; separate tabs stay open. See `main.js` for the caller, `tasks.js` for page methods, `index.ts` for the data operation and `adapters/` for Vue and React cleanup.
