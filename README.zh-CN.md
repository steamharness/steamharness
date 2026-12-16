<img src="docs/assets/brand/steamharness-icon-64.png" width="64" height="64" alt="SteamHarness 标志">

# SteamHarness

SteamHarness 提供 TypeScript SDK、命令行工具和工作站，用于在本机创建和运行 AI 项目。你可以做一个支持多轮对话的 Bot、编排按步骤执行任务的 Workflow，或为项目添加可交互的 Kanban 页面。项目既能在终端运行，也能在 Studio 中查看输出和执行轨迹。

[官网](https://steamharness.yuhe.space/) · [文档](https://docs.steamharness.yuhe.space/) · [English](README.md)

## 开始使用

在 SteamHarness Studio 中运行 **Hello 工作流**。示例输出固定文本，不需要登录或配置模型密钥。登录后可查看账号可用的内置模型和使用 Store，也可在设置中添加自定义模型。项目使用账号或模型时单独申请授权。

[Studio 安装指南](https://docs.steamharness.yuhe.space/guides/studio/installation/) · [运行第一个项目](https://docs.steamharness.yuhe.space/guides/quickstart/)

<img src="docs/images/studio/zh-cn/conversation.png" width="760" alt="在 SteamHarness Studio 中运行的 Bot 对话">

如果习惯用终端，可以在项目中安装 SDK 和 CLI，然后运行 `pnpm exec steamharness --help`。进入含有 `steamharness.json` 的目录后，使用 `pnpm exec steamharness check .` 校验项目，使用 `pnpm exec steamharness run .` 运行默认入口。

[CLI 指南](https://docs.steamharness.yuhe.space/cli/overview/) · [Core API](https://docs.steamharness.yuhe.space/core-api/overview/)

## 仓库内容

| 目录 | 内容 |
| --- | --- |
| [`core/`](core/) | TypeScript 运行时与 SDK，包名为 `steamharness` |
| [`cli/`](cli/) | `steamharness` 命令，包名为 `@steamharness/cli` |
| [`studio/`](studio/) | 基于 VS Code OSS 的 Studio 工作站 |
| [`shared/`](shared/) | SDK、CLI 和 Studio 共用的包 |
| [`studio/build-in/`](studio/build-in/) | 随 Studio 分发的开发助手和分析项目 |
| [`docs/`](docs/) | 中英文文档及文档站 |

## 从源码开发

Core、CLI、共享包和内置项目共用根目录的 pnpm 工作区。在根目录安装依赖并运行检查。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm check
corepack pnpm typecheck
corepack pnpm test
```

Studio 使用独立的工具链和固定版本的 VS Code fork。构建工作站前，请按 Studio 的源码运行说明准备环境。修改文档后可运行 `node docs/scripts/validate-docs.mjs`。

[Studio 源码运行说明](studio/README.md) · [仓库规则](AGENTS.md) · [MIT 许可证](LICENSE)
