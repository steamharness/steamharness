# 项目依赖 / Project dependencies

分别在 `provider` 和 `consumer` 安装匹配的 Core 和 CLI，再在各自目录中运行 `pnpm dev`。两个目录是独立项目，不需要模型。

1. 在 `provider` 运行 **Check stock**。商品 `A-17` 的库存是 24。这个项目只导出 `stock` 入口的 `call` 能力。
2. 在 `consumer` 运行 **Check order**。结果列出别名 `inventory` 请求的能力。未绑定时会显示 `PROJECT_DEPENDENCY_UNBOUND`，不会猜测相邻目录，也不会把未查询到的库存当成零。
3. 在两个目录中分别运行 `pnpm exec steamharness structure . --json`，对比 `imports.inventory.entries` 和 `exports.entries`。这两份声明匹配，但本身不授予执行权限。

在源码仓验证时，先构建 Core 和 CLI，再在两个项目中分别运行 `pnpm release` 生成本地发行包。在 `studio` 目录运行 `npm run test:project-dependencies`。测试宿主只在本次进程内提供绑定，分别验证源码和发行包返回库存 24。

## Try it in English

Install matching Core and CLI packages in `provider` and `consumer`, then run `pnpm dev` in each directory. These are separate projects. Neither requires a model.

1. Run **Check stock** in `provider`. Product `A-17` has 24 units. The project exports only `call` on `stock`.
2. Run **Check order** in `consumer`. It lists the capabilities requested through `inventory`. Without a binding, the result shows `PROJECT_DEPENDENCY_UNBOUND`. It does not search adjacent folders or report zero stock.
3. Run `pnpm exec steamharness structure . --json` in both directories. Compare `imports.inventory.entries` with `exports.entries`. Matching declarations do not grant permission to execute code.

To test from a source checkout, build Core and CLI, run `pnpm release` in both projects, then run `npm run test:project-dependencies` in `studio`. The test host binds the two projects for this process only and checks that both source and release return 24 units.
