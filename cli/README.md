# @steamharness/cli

Unified local and server workspace CLI for SteamHarness projects.

```bash
pnpm add -D steamharness @steamharness/cli
steamharness --help
```

## Project templates

`dist/project-templates.mjs` exports `listProjectTemplates`, `createProjectFromTemplate`,
`registerTemplateProject`, and `validateProjectName` for hosts such as Studio. The catalog in
`src/project-templates/catalog.json` owns bilingual names, descriptions, project type,
starter/example purpose, entrypoint, and file mappings. Add an entry and its source files
to extend the catalog without changing the host layout.

Creation accepts an existing absolute parent directory, a portable folder name, and exact
published Core/CLI versions. It creates a new directory and does not overwrite an existing
folder. Without a Server connection, Studio leaves the project ID empty. The local runtime
identifies the project by its directory, so it can run and reopen without registering.

When a host supplies `allocateProjectId`, creation uses the Server-assigned UUID. If allocation
fails, creation still writes the complete project with an empty `steamharness.json.id` and
returns `idAllocationError`. Hosts can open the source folder, install dependencies, and use
`registerTemplateProject` to retry registration later. Local validation does not need an ID. Registration replaces
only the empty ID and rejects manifest edits made during the request. Explicit cancellation
still cancels creation; invalid paths and file-write failures remain errors.

Hosts can set `deferProjectId: true` to create complete files immediately with an empty ID,
without invoking the allocator. When Studio already has a project Server connection, it
requests a private project ID during creation. Installing dependencies or retrying local
setup never registers the project a second time.

Workflow and Bot projects include `run:json`; Kanban projects build static HTML. The example task board keeps tasks in page memory for each configuration and supports JSON export. Reloading the page resets those tasks.

Studio 新建项目时，有项目服务器连接就申请私有项目 ID；未连接时保留空 ID。登记失败也保留完整源码。
安装依赖后可直接本地运行，不必等到登录或补办 ID。导入源码默认沿用原 ID；如需独立发布，在导入提示或
源码的 `steamharness.json` 中选择「申请自己的项目 ID」。确认后才会创建新记录，原服务器项目不变。
Workflow 和 Bot 提供 `run:json`，Kanban 只提供 `dev` 和 `inspect`。示例任务看板按配置在页面内存中保存任务，可导出 JSON；重新加载页面后任务会重置。
