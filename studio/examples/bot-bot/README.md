# Bot → Bot

在 Studio 导入这个目录，或安装与项目匹配的本地 Core 和 CLI 后执行 `pnpm dev`。在模型设置中选择支持工具调用的模型，打开 `assistant`。

1. 发送「请独立审阅：我们将尽快回复」。点击回复中的卡片，查看 `reviewer` 的原始对话。
2. 发送「持续审阅：我们将在明天答复」，再发送「继续审阅：我们将在明天中午前答复」。两次预览各自保留当轮问答，点标题可以打开同一个审阅会话。
3. 发送「请在后台审阅：周五开放报名」。确认发送后，主助手拿到回执。打开卡片查看进度。
4. 发送「请独立审阅并确认定稿：周五上午开放报名」。审阅 Bot 请求确认时，在卡片指向的会话中决定是否允许。示例不会发布内容。

## Try it in English

Import this directory in Studio or install matching local Core and CLI packages and run `pnpm dev`. Choose a model that supports tools and open `assistant`.

1. Send “Independently review: We will reply soon.” Open the card to see the original review.
2. Send “Start an ongoing review: Expect a reply tomorrow.” Then send “Continue the review: Expect a reply by noon tomorrow.” Each preview keeps its own question and answer. Both titles open the same conversation.
3. Send “Review in the background: Registration opens Friday.” Approve sending the message. The receipt links to the running conversation.
4. Send “Independently review and confirm the final wording: Registration opens Friday morning.” Decide whether to allow the tool in the reviewer's conversation. Nothing is published.
