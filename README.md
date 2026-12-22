<img src="docs/assets/brand/steamharness-icon-64.png" width="64" height="64" alt="SteamHarness logo">

# SteamHarness

SteamHarness is a TypeScript SDK, CLI, and workbench for AI projects you build and run locally. Create a Bot for multi-turn conversations, define a Workflow that runs a series of tasks, or add a Kanban entry with its own web interface. Run the project from the terminal or open it in Studio to inspect the output and execution trace.

[Website](https://steamharness.yuhe.space/) · [Documentation](https://docs.steamharness.yuhe.space/en/) · [简体中文](README.zh-CN.md)

## Get started

Run the **Hello workflow** example in SteamHarness Studio. Local development needs neither a SteamHarness account nor a model key for this example. Sign in to see your built-in models and use Store, or add a custom model in Settings. Studio asks for project access separately.

[Studio installation](https://docs.steamharness.yuhe.space/en/guides/studio/installation/) · [Run your first project](https://docs.steamharness.yuhe.space/en/guides/quickstart/)

<img src="docs/images/studio/en/conversation.png" width="760" alt="A Bot conversation running in SteamHarness Studio">

If you work in the terminal, install the SDK and CLI in a project and run `pnpm exec steamharness --help`. In a folder with a `steamharness.json` file, `pnpm exec steamharness check .` validates the project and `pnpm exec steamharness run .` runs its default entry.

[CLI guide](https://docs.steamharness.yuhe.space/en/cli/overview/) · [Core API](https://docs.steamharness.yuhe.space/en/core-api/overview/)

## In this repository

| Directory | Contents |
| --- | --- |
| [`core/`](core/) | TypeScript runtime and SDK, published as `steamharness` |
| [`cli/`](cli/) | The `steamharness` command, published as `@steamharness/cli` |
| [`studio/`](studio/) | Studio workbench built on VS Code OSS |
| [`shared/`](shared/) | Packages shared across the SDK, CLI, and Studio |
| [`studio/build-in/`](studio/build-in/) | The steamharness assistant and analysis projects bundled with Studio |
| [`docs/`](docs/) | English and Simplified Chinese documentation and the documentation site |

## Develop from source

Core, CLI, shared packages, and built-in projects use the root pnpm workspace. Install dependencies and run the repository checks from the root.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm check
corepack pnpm typecheck
corepack pnpm test
```

Studio uses its own toolchain and checks out a pinned VS Code fork. See the Studio setup instructions before building the workbench. For documentation changes, run `node docs/scripts/validate-docs.mjs`.

[Studio source setup](studio/README.md) · [Repository guidelines](AGENTS.md) · [MIT license](LICENSE)
