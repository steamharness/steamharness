# Kanban Bot

这个项目有两个入口：`main` 是看板，`assistant` 是使用宿主模型的 Bot。看板用 `window.steamHarnessKanban.entries.bot("assistant")` 连接同一个 Bot，不依赖前端框架。

## 运行

在本目录安装依赖后执行 `npm run build`，再用 Studio 打开本目录，选择 `main`。在 Studio 的模型设置中选择可用模型，并在首次使用时确认项目授权。资源卡片和 Server 静态预览不能运行 Bot。

在已构建 Core 和 CLI 的源码工作区中，也可以从本目录启动本地 CLI Web：

```sh
node build.mjs
node ../../../cli/dist/index.js web . --no-open
```

在本机打开终端输出的地址。地址包含临时会话凭证，不要转发。独立安装了匹配版本的 CLI 后也可以用 `npm run dev`。

## 验证

1. 在「单会话」里发送消息，在右侧 Bot 控制区写入草稿。原生输入框会显示同一份草稿。
2. 切到「工作区」，从原生侧栏新建或选择会话。右侧选择器会跟随切换。
3. 切到「API」，原生界面会卸载。在控制区发送消息，观察快照的 `messages`、`queue` 和运行状态。切回单会话查看相同的回复。
4. 单独打开 `assistant` 入口，选择同一会话核对历史。另一个窗口占有写入权时，当前会话只读。审批和敏感输入只能在原生界面处理。

## 接入现有看板

```ts
const bot = window.steamHarnessKanban.entries.bot("assistant");
const client = await bot.open({ conversationId: "kanban-bot" });
const view = await client.mount(container, { mode: "conversation" });
await view.setMode("workspace");
```

`container` 需要明确的高度。只用 API 时省略 `mount`，通过 `client.subscribe` 接收状态。`view.dispose()` 只卸载界面，`client.dispose()` 释放整个连接。释放连接不取消运行中的任务。

切到「只读预览」可查看当前会话的一轮问答。示例把 `requestId` 传给 `mount()`，保留该轮内容。需要发送消息或处理确认时，切回「单会话」或「工作区」。

直接等待一次回复用 `await bot.ask("检查这段文案")`。`await client.send(text)` 返回消息回执。用 `await receipt.wait()` 等待这条消息；保存回执后，可用 `await bot.reconnect(receipt)` 重新连接，不会重新发送。遇到 `waiting_for_input`，请用户到对应会话确认。

原生 JavaScript 示例在 [board.js](board.js)。[Vue](adapters/vue.ts) 和 [React](adapters/react.ts) 各导出一个 `BotChat` 组件，传入 `entryId`、`conversationId` 和可选的 `mode`。两个组件共用 [connect.ts](adapters/connect.ts) 管理异步挂载和释放。

安装 Studio 的测试依赖和 Chromium 后，在 Studio 目录运行 `node tests/kanban-bot-ui.mjs`。该脚本启动本地测试服务，使用固定流式回复验证原生 UI、普通 JavaScript、Vue 和 React，不调用线上模型。可用 `STEAMHARNESS_TEST_CHROMIUM` 指定 Chromium 可执行文件。
