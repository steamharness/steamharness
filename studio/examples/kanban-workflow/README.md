# Kanban Workflow

在本目录安装依赖并运行 `npm run build`，然后在 Studio 打开项目，选择 `main`。也可以在已构建 Core 和 CLI 的源码工作区中运行：

```sh
node build.mjs
node ../../../cli/dist/index.js web . --no-open
```

打开终端输出的本地地址。地址包含临时会话凭证，不要转发。本示例不需要模型或外部服务。

1. 点击「估算」。看板用 `call()` 读取结果，运行列表不会增加记录。
2. 点击「生成报告」。`start()` 返回运行句柄，单次运行界面逐段显示输出。切到「只读预览」可以检查进度、流程和输出，不会显示审批控件。切到「工作区」可查看原生历史，切到「API」可查看运行数据。
3. 勾选「生成前人工确认」并启动新任务。在单次运行界面填写备注后继续。关闭界面不会停止任务，需停止时点击方形按钮。
4. 单独打开 `analysis` 入口，查看相同记录。刷新看板后点击右侧历史条目，通过 `open(runId)` 重新连接。

```js
const workflow = window.steamHarnessKanban.entries.workflow('analysis');
const run = await workflow.start('generate', { topic: 'Weekly', steps: 4 });
const view = await workflow.mount(container, { mode: 'run', runId: run.id });
const state = await run.wait();
const page = state.output;
```

容器需要明确的高度。纯 API 调用可省略挂载。组件卸载时调用 `view.dispose()` 和 `run.dispose()`。完整页面见 [board.js](board.js)，执行逻辑见 [index.ts](index.ts)。

[Vue](adapters/vue.js) 和 [React](adapters/react.js) 各导出 `RunView` 组件。传入 `entryId="analysis"` 显示工作区，另传 `runId` 即可只显示指定运行。两个组件共用 [mount.js](adapters/mount.js) 处理异步挂载和卸载。

在 Studio 源码目录执行 `npm run test:kanban-workflow-ui` 可运行无头浏览器测试。用 `STEAMHARNESS_TEST_CHROMIUM` 指定 Chromium，或设置 `STEAMHARNESS_TEST_PROJECT` 指向本地发行包的项目目录。
