# __PROJECT_TITLE__

Harbor Release Workspace is a React, Vite, and shadcn/ui Kanban project. Open it in SteamHarness Studio to explore the shadcn components in a release workflow.

- **Overview** shows launch progress, a chart of verification checks, and milestone dates.
- **Tasks** lets you search, create, and move tasks in a board or table.
- **Deployments** lets you filter build records by environment and complete a sample review in the detail panel.
- **Milestones** lets you select a date and filter completed events on the release calendar.

Task and review changes stay in the current page session. Edit the sample data in `src/board-data.ts` and the views in `src`. Run `pnpm install` before the first edit, then run `pnpm build` and refresh the preview. The Kanban entry is `dist/steamharness/build/main/index.html`.

港湾发布工作台使用 React、Vite 和 shadcn/ui。用 SteamHarness Studio 打开项目，即可体验发布流程中用到的组件。

- **总览**展示上线进度、验证趋势图和里程碑日期。
- **任务**支持在看板和列表中搜索、新建和移动任务。
- **部署记录**可按环境筛选，在详情侧栏完成示例审核。
- **里程碑**提供日历，支持按日期查看及筛选已完成事项。

任务和审核改动保留在当前页面会话中。在 `src/board-data.ts` 修改示例数据，在 `src` 内修改各页面。首次开发时运行 `pnpm install`，修改后运行 `pnpm build` 并刷新预览。看板入口是 `dist/steamharness/build/main/index.html`。

The layout adapts the [shadcn/ui Sidebar Block (sidebar-07)](https://ui.shadcn.com/blocks/sidebar#sidebar-07). See [LICENSE.md](./LICENSE.md) and [Geist-OFL.txt](./Geist-OFL.txt) for the shadcn/ui and Geist licenses.
