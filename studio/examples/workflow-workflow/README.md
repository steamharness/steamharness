# Workflow → Workflow

在 Studio 中导入此目录，或安装匹配的本地 Core 和 CLI 后执行 `pnpm dev`。示例不需要模型或网络服务。

1. 打开 `pipeline`，运行 **Prepare report**。保留默认的 **Review first**，可以在结果里查看子任务的等待状态、流程和日志。
2. 点击卡片进入 `analysis` 的原生运行记录，填写审阅意见并确认。报告逐段生成。耗时估算用 `call()`，不占用运行历史。
3. 回到 `pipeline`，运行 **Check latest report**。它用 `open()` 读取已有记录，不会重复生成报告。
4. 取消 **Review first** 并再次运行 **Prepare report**，查看父流程直接等待子任务完成的结果。

## Try it in English

Import this directory in Studio, or install matching local Core and CLI packages and run `pnpm dev`. No model or network service is required.

1. In `pipeline`, run **Prepare report** with **Review first** selected. The inline result shows the pending run, its steps and its log.
2. Open the card, enter a review note in `analysis` and confirm. The report streams in three sections. The estimate uses `call()` and creates no history record.
3. In `pipeline`, run **Check latest report** to reopen the same record without generating a duplicate.
4. Clear **Review first** and run **Prepare report** again to let the parent wait for completion.
