# Workflow → Bot

在 Studio 导入此目录，或安装与项目匹配的本地 Core 和 CLI 后执行 `pnpm dev`。选择支持工具调用的模型，打开 `editorial`。

1. **Review now**：输入「请审阅：我们会尽快答复」，点击运行。结果中直接显示本次审阅的问答。点标题在右侧打开原会话。
2. **Review in background**：填写稿件编号和文案。`accepted` 或 `queued` 表示已接收，点击卡片可查看进度。不同稿件请使用不同编号。
3. **Check draft**：输入同一编号，读取原请求的状态和回复，不会再次发送。
4. 在 **Review now** 输入「请确认定稿：周五上午开放报名」。当 Bot 请求审批时，点击卡片，在目标会话中决定是否允许。示例不会发布内容。

## Try it in English

Import this directory in Studio, or install matching local Core and CLI packages and run `pnpm dev`. Choose a tool-capable model and open `editorial`.

1. **Review now**: Run the default draft. The result shows the question and answer. Click the title to open the original conversation on the right.
2. **Review in background**: Enter a draft ID and text. `accepted` or `queued` confirms delivery, not completion. Open the card to follow progress. Use a different ID for each draft.
3. **Check draft**: Enter the same ID to read the original request without sending it again.
4. In **Review now**, enter “Please confirm the final wording: Registration opens Friday morning.” If the Bot requests approval, open its card and decide there. Nothing is published.
