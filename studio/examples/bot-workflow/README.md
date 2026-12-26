# Bot → Workflow

使用支持 `context.entries.workflow()` 的 Core 和 CLI 安装项目依赖。在 Studio 打开 `assistant`，或运行 `pnpm dev`。选择支持工具调用的模型。

1. 发送「估算三段产品周报」。`estimate_report` 直接返回估算时间，运行历史不变。
2. 发送「生成三段产品周报」。如果工具需要审批，请先确认。直接查看回复里的运行进度和报告。点击标题在右侧打开「产品周报」原始记录。
3. 发送「生成需要确认的发布回顾」。点击新卡片，在运行界面填写 Note 并确认。Bot 的工具审批与报告的表单确认是两个独立步骤。
4. 发送「读取最新报告」。Bot 重新读取已有运行。刷新对话后，之前的卡片仍指向各自的运行记录。

`index.ts` 声明允许模型使用的工具，并在用户询问最新结果时读取历史。`reports.ts` 定义 `estimate` 和 `generate` 操作。示例数据来自本地，不调用外部报告服务。

## Try it

Install Core and CLI builds that support `context.entries.workflow()`. Open `assistant` in Studio or run `pnpm dev`. Choose a model with tool support.

Ask for an estimate for a three-part weekly update. Next, request the actual report and follow progress inline. Click the title to see the original run on the right. Request a second report with review enabled and fill in the Note field in its run view. Tool approval and report confirmation are separate. Ask for the latest report or click an earlier card to return to a specific run.
