# SteamHarness 公开文档站

在 `docs/` 更新 Markdown 或 MDX。用 Node 24 和 Corepack 在本机打开预览。

```sh
cd docs-site
corepack pnpm --ignore-workspace install --frozen-lockfile
corepack pnpm --ignore-workspace start
```

GitHub Actions 在 `main` 的文档更新后构建简体中文和英文站点。页面地址由仓库的 Pages 配置提供。站点产物只用 `docs/` 中的公开内容。

## 发布 Studio

1. 在 `docs/guides/releases/studio/` 和 `docs/en/guides/releases/studio/` 写同版本的 MDX 日志。沿用 `studio/config/product.json` 的 `studioVersion`。
2. 将定版提交合入 `main`，确认 GitHub Pages 上的两个版本页都能打开。
3. 给该提交打 `studio/vX.Y.Z` tag 并推送。`Release Studio` 工作流发布 Windows 安装包、SHA-256 文件和双语摘要。摘要与详情链接从版本页生成。

Core 和 CLI 沿用 `steamharness/vX.Y.Z` tag 与独立的 npm 工作流。
