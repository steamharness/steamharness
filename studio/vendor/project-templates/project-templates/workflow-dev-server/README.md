# __PROJECT_TITLE__

Persistent local web dev server workflow example for SteamHarness.

## What this demonstrates

- Runs a persistent background-safe server task using `steamharness.createProcessNode({ persistent: true })`.
- Streams live logs continuously into the Workflow display area while the left sidebar keeps showing the task as running.
- Detects local URLs (such as `http://localhost:4173/`) as one-click buttons and cleanly stops the entire process tree when you click **Stop**.
- Works out of the box with the bundled Node web server (`dev-server.mjs`), or set **Custom command** to `npm run dev` and **Project directory** to your own web app.

## 演示内容

- 使用 `steamharness.createProcessNode({ persistent: true })` 持久运行本地 Web 开发服务。
- 运行期间主内容区持续流式输出日志，自动识别可点击的本地地址（如 `http://localhost:4173/`），左侧列表持续显示运行状态。
- 点击**停止**后自动终止整个子进程树并释放端口。
- 默认无需额外依赖即可直接点击**运行**体验内置示例服务；也可以填写自定义命令（如 `npm run dev`）和项目目录来启动你自己的 Web 项目。
