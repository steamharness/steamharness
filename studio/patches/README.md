# 上游补丁

`npm run prepare:studio` 按文件名顺序应用此目录的 `*.patch`，例如 `0001-*.patch`。已经应用的补丁通过反向检查识别；出现冲突会停止并保留本地改动。

`0001-use-upstream-builtin-artifacts.patch` 让固定版本的内置扩展从其原始 GitHub Release 下载，避免切换 Open VSX 后下载到不同字节而无法通过上游 SHA-256 校验。

`0002-studio-hide-accounts.patch` 添加产品级账号入口开关，隐藏桌面和 Web 的 Accounts 入口及其恢复菜单。

`0005-studio-panel-views.patch` 添加产品级 `disabledWorkbenchViews`，在注册时过滤指定视图，使 Studio 底部仅保留终端和按项目显示的资源标签。

`0006-studio-ports-container.patch` 在 Ports 被产品配置禁用时跳过空面板容器的创建，端口转发能力继续可用。

`0003-studio-workflow-titlebar.patch` 添加顶部运行项目图标按钮，沿用工具栏前景色和悬停反馈，保留操作提示。

`0007-studio-run-debug-view.patch` 在 Run and Debug 没有可用视图时隐藏其活动栏入口，Studio 通过 `disabledWorkbenchViews` 禁用对应视图。

`0008-studio-disabled-tree-views.patch` 跳过已禁用视图的数据提供者注册，避免移除 NPM Scripts 等扩展视图后仍弹出缺失视图错误；npm 任务等其他功能继续使用原有扩展。

`0009-studio-webview-resize-observer.patch` 在被观察文档所属的窗口中创建尺寸观察器，避免嵌入页面持续触发 ResizeObserver 循环日志，并在页面卸载时释放观察器。

`0012-studio-native-clipboard.patch` 在 Studio 的粘贴命令中通过原生宿主读取文字和图片，交给内嵌输入框处理，避免跨域页面的剪贴板权限拦截；其他扩展沿用原有编辑命令。

`0014-studio-ci-serial-build.patch` 在 `STUDIO_CI_SERIAL_BUILD=1` 时串行构建客户端、内置扩展和 Copilot，并逐个编译内置扩展，降低完整 CI 的内存和进程占用；默认开发构建仍并行执行。

`0016-studio-start-workspace.patch` 为无文件背景、空白可编辑 Untitled 和独立开始标签页提供共用原生工作台；模板、项目、账户与运行状态由 Studio 扩展提供，输入继续使用原 Monaco 文档。

`0017-studio-project-icons.patch` 让开始页最近项目和原生打开最近列表使用统一项目类型图标；打开最近先展示列表，再异步读取 Studio 的静态检测结果，保留过滤、选择、移除和窗口打开选项。

`0018-studio-project-creation-dialog.patch` 将开始页创建入口合并为一个原生弹窗，集中选择类型、模板、名称和目录；当前项目使用带运行按钮的卡片。弹窗支持表单校验、目录选择、键盘焦点循环和窄视口。

`0019-studio-start-button-icons.patch` 为开始页新建项目和运行项目按钮显式设置白色图标，避免被工作台通用图标颜色覆盖。

`0020-studio-start-overlay-layer.patch` 将空白 Untitled 的开始面板置于编辑器缩略图之上，避免按钮背景、项目卡片及右侧操作被缩略图画布覆盖。

`0021-studio-native-untitled.patch` 移除 Untitled 的开始面板并恢复原生空白文本编辑；关闭编辑器背景和标签栏空白处双击自动新建文件的行为。

`0022-studio-start-loading.patch` 为开始页首次加载添加主题适配的骨架占位与加载指示，隐藏尚未填入文字的按钮，并支持减少动态效果。

`0023-studio-server-projects.patch` 在顶部运行按钮右侧添加上传入口，并在开始页展示项目版本及上传、下载、版本入口。

`0024-studio-start-responsive-header.patch` 保持开始页标识与标题并排，按编辑区宽度调整间距和操作区换行，避免窄分栏将标识推到独立一行。

`0025-studio-project-upload-dialog.patch` 将项目上传集中到原生弹窗，展示项目、版本、服务器和目录，支持多行发布说明、上传进度、结果、失败反馈及取消。

`0026-studio-project-update-notifications.patch` 在开始页项目卡片展示本地与服务器版本、新版本提醒及升级入口，由扩展提供统一版本状态与升级操作。

`0027-studio-start-toolbar.patch` 将开始页顶部操作收拢为横向排列的新建项目与刷新按钮，链接导入保留在新建项目弹窗中。

`0028-studio-account-menu.patch` 将 Studio 头像入口改为独立账号弹层，展示开源账号的头像、昵称、邮箱与服务器状态，提供个人信息、刷新资料和退出入口；扩展账号授权管理继续通过命令面板使用。文案与公开展示数据由 Studio 扩展提供。

`0029-studio-account-menu-focus.patch` 将账号菜单的初始焦点放在弹层容器，避免默认高亮个人信息按钮，并保留键盘导航与焦点提示。

`0030-studio-project-upload-options.patch` 让原生上传框展示宿主提供的通用复选项，并独立显示上传成功后的后续操作结果；成功后锁定选项与上传入口。

`0031-studio-project-avatars.patch` 让开始页项目卡片、最近项目和打开最近列表展示项目声明的图标与配色，保留未识别目录和工作区的原有图标。

`0032-studio-avatar-actions.patch` 为开始页项目头像增加可键盘访问的打开项目入口，沿用运行项目按钮的命令和反馈。

`0033-studio-start-recent-avatar-spacing.patch` 为最近项目的头像预留完整列宽与文字间距，并让普通文件夹图标和项目头像的名称对齐。

`0038-studio-steam-group-lifecycle.patch` 固定 Steam 左侧运行画布，统一保护分屏、移动、复制、合并及替换操作；右侧分屏标签按分组独立管理，关闭空分组自动回收，项目关闭重开及模式往返保留正确归属。

`0039-studio-steam-tools.patch` 将 Steam 工具区改为圆角标签并保留最右侧显隐按钮，隐藏其他布局和运行区编辑器操作；终端移入工具区，增加浏览器和其它项目入口。固定左侧项目身份，恢复重载前选中的工具编辑器，避免源文件迁移抢占选中标签。

`0043-studio-steam-tab-navigation.patch` 为 Steam 工具导航和实例标签增加主题背景与四周留白，保持新增按钮在左侧、操作按钮在右侧；同步导航高度与工具内容区布局，实例标签使用独立圆角和间距。

`0044-studio-steam-tab-actions.patch` 将两级新增按钮移到各自标签列表之后，实例下拉按钮紧随新增按钮；工具分类使用更小的标签和文字，导航图标统一采用紧凑尺寸，并在空间不足时保留操作按钮。

`0045-studio-steam-editor.patch` 在 Steam 工具区增加原生编辑器，将项目文件与文件预览统一放入下层标签。通过稳定的网格宿主将原生资源管理器、搜索和源代码管理等侧栏放在代码右侧，支持宽度调整、原生文件打开与保存、关闭确认以及模式往返恢复，保留左侧运行页面。

`0046-studio-steam-tools-width.patch` 将 Steam 工具区默认宽度设为窗口的三分之一。网格向布局服务提供用户调整完成事件，按工作区保存拖动或命令调整的宽度；工具显隐、模式往返和重载恢复同一偏好，窗口尺寸约束不写回保存值。

`0047-studio-steam-tab-hierarchy.patch` 让 Steam 工具分类标签均分顶部可用宽度，增加主标签高度；实例标签使用更小的字号、高度和内边距，并以独立主题背景区分两层导航，标签过多时保留横向滚动及尾部操作按钮。

`0048-studio-mode-motion.patch` 将 IDE / Steam 入口改为当前模式胶囊和滑动图标，控件固定在独立顶层；统一两个方向的离场、入场与加载反馈，包含标题栏、侧栏、状态栏和嵌入页面，并支持连续切换及系统和工作台的减少动态效果设置。

`0049-studio-mode-transition-cancellation.patch` 在每个切换阶段检查请求版本，避免反向操作执行过期布局或初始化，并保存取消启动后的模式选择；异步恢复期间隐藏新出现的区域，先清除临时位移再测量布局，动画结束后重新对齐加载遮罩。

`0051-studio-steam-native-tool-tabs.patch` 将下层工具实例切换为各分类独立的原生编辑器组，复用 VS Code 标签、预览、固定、拆分和右键关闭操作；默认工具视图保留控制器并支持原生序列化，终端关闭分类或返回 IDE 时保留 shell 会话。上层分类提供关闭、关闭其他和全部关闭。

`0052-studio-start-empty-badge.patch` 让开始页标识的隐藏状态优先于徽标布局样式，空内容时移除边框及占位。

`0053-studio-mode-panel-state.patch` 在退出 Steam 时先隐藏工具栏，再移除首页上下文并恢复视图位置，避免自动聚焦终端后延迟展开底部面板；只重新打开 IDE 中原本可见的视图容器。

`0057-studio-language-command-service-lifetime.patch` 在语言切换命令的首次异步调用前获取所需服务，避免点击语言或重启应用时使用已失效的服务访问器。

`0060-studio-start-settings-entry.patch` 将开始页徽标移到左侧标题旁并移除顶部刷新按钮；齿轮入口统一通过鼠标、键盘及触控直接打开 Studio 设置页，使用双语标签与按钮语义。

`0064-studio-windows-background-updater-paths.patch` 统一安装目标与后台更新辅助程序的扩展长度路径转换，避免传统目录替换在较深依赖路径上重试失败。

`0067-studio-start-recent-projects.patch` 为最近项目中当前窗口打开的文件夹或工作区显示“当前项目”标记，状态与双语标签由 Studio 扩展提供。

`0070-studio-start-partial-status.patch` 让开始页展示可读取项目的统计，局部项目异常不再使整组计数显示为不可用；具体读取异常仍由 Studio Analysis 展示。

新内核修改应通过 `git diff` 导出统一格式补丁，并排除脚本生成的 `product.json` 及 Studio 扩展链接。品牌配置由 `config/product.json` 维护。

`0072-studio-project-release.patch` 在运行右侧增加发行运行入口，上传弹窗显示实际模式和入口；发行项目固定使用 Steam 布局，启动失败也不回退 IDE。

`0078-studio-start-recommendations.patch` 在开始页的当前项目区域支持可选的宿主推荐列表，沿用原生项目头像、主题与动作控件；未提供推荐状态时保持原有当前项目展示。

`0215-studio-store-import-progress.patch` 将商店导入链接交给桌面启动台。项目仓库展示当前账号的下载进度、归档校验及解包状态。

`0216-studio-library-copy-identity.patch` 在仓库中展示应用用途、本地副本与商店上架状态。

`0217-studio-restore-local-library-actions.patch` 在本机仓库就绪时启用运行、新建和导入操作。

`0218-studio-launchpad-account-connection.patch` 保留启动台的账号校验状态，在连接异常时允许用原会话重试。

`0219-studio-library-group-gallery.patch` 将仓库侧栏改为单行，展开分组可查看该组的等高项目卡片。

`0220-studio-library-copy-labels.patch` 以常规字重显示项目名，在展开的子项中标明副本类型和版本，在卡片上用商店图标标明上架状态。

`0221-studio-library-uniform-card-width.patch` 让「最近打开」横向列表沿用项目仓库的列宽。

`0222-studio-project-import-options.patch` 在增强版启动台的「导入项目」中提供本地文件夹与链接两种方式，新建项目弹窗仅选择项目模板。

`0223-studio-library-group-filters.patch` 让展开的分组按当前项目标签筛选卡片。

`0224-studio-download-runtime-progress.patch` 在启动台展示运行环境的准备进度，支持取消、重试，并在项目就绪后打开。

`0225-studio-library-hover-pin.patch` 在鼠标移到项目行或键盘聚焦图钉时，悬浮显示固定操作。

`0226-studio-library-startup-appearance.patch` 让桌面启动台在后台核对账号和项目时保留上次的卡片名称、头像和多入口图标。

`0227-studio-launchpad-toolbar-preview.patch` 让桌面启动台从本地会话显示账号头像，并在后台核对通知期间保留上次的未读圆点。

`0307-studio-notification-center.patch` 在桌面和 Web 启动台提供通知中心、分区未读气泡和最近一条通知预览。托盘操作只管理通知，聊天继续使用会话自己的阅读状态。

`0308-studio-launchpad-window.patch` 让启动台按窗口跟踪可见性、标题栏控件和键盘焦点。仓库或通知刷新时，焦点会回到原来的操作。

`0309-studio-tray-navigation.patch` 使用工作台协议加载托盘预览。点击预览可查看通知详情或打开对应会话。切换账号后，旧预览失效。

`0310-studio-notification-reading.patch` 用圆点和加粗标题标出未读通知。打开详情后自动标为已读。全部已读按来源和线上、本地筛选生效，保留聊天未读数。

`0311-studio-tray-preview.patch` 在 macOS 菜单栏和 Windows 系统托盘显示未读数字。预览列出通知图标、时间和会话未读数，可用方向键浏览，也可直接打开通知中心。

`0312-studio-notification-cache.patch` 让启动台按账号预取通知首页。返回相同列表时直接显示缓存，新消息、已读和账号切换会使旧内容失效。

`0313-studio-notification-delivery.patch` 让重要通知和待确认事项各自保留桌面提醒。打开本地汇总时，仅将详情中显示的版本标为已读。

`0314-studio-store-developer.patch` 在项目概览和启动台仓库中显示商店返回的开发者名称。项目下架后，仓库卡片和详情会移除署名。

`0315-studio-library-filters.patch` 将项目类型与副本、状态分开筛选。多入口项目按各自的入口类型匹配，批量更新只处理筛选结果中的项目。

`0316-studio-launchpad-titlebar.patch` 修复桌面启动台首次加载时标题栏按钮重叠的问题。窗口按钮的样式加载后，启动台会按按钮的实际宽度调整预留空间。

`0317-studio-desktop-workbench.patch` 在执行工作台代码前预加载开发版脚本和样式。启动台加载超过 30 秒时继续显示进度，保留手动重试按钮。只有加载失败时，焦点才会移到“重试”。

`0318-studio-windows-reopen.patch` 处理 Windows 静默更新期间的启动请求。安装器替换文件时，旧程序会记下请求并退出。替换成功后，安装器再打开 Studio。

`0319-studio-workbench-order-motion.patch` 在工作台首页或侧栏拖动项目时，项目跟随指针移动，相邻项目滑开让位。侧栏的已固定记录也支持这种排序方式。在同一组内松手即可保存新顺序，按 Esc 取消。

`0320-studio-notification-avatars.patch` 让托盘、通知中心和侧栏预览显示项目或会话头像。任务状态标在项目头像右下角。没有头像时，显示对应的分类或状态图标。

`0321-studio-notification-navigation.patch` 让通知中心、侧栏预览、托盘和桌面提醒直接打开目标。IDE 助手通知会切回原工作区并定位到对应回复，托盘不会抢回焦点。右键仍可查看详情。

`0323-studio-welcome-pack.patch` 在启动台首页显示当前账号可领的新手套餐。通知中心的领取提示会打开账号设置。首页领取成功后会进入助手。

`0324-studio-project-notification-history.patch` 在通知中心、侧栏预览和托盘中打开项目通知的详情。详情按时间列出运行通知，并提供打开原运行的入口。

`0325-studio-notification-reconciliation.patch` 在首次连接 IM 时核对通知缓存，补齐启动台预取后到达的会话摘要。新人套餐在 Studio 账号页领取，已处理的待办可在列表中查看原文。

`0326-studio-workbench-assistant.patch` 允许在内置助手右侧再开一个助手。浏览普通文件夹、项目源码或使用文件夹 Bot 时，右侧助手自动选中对应的工作目录。没有指定目录时，可以在新对话中选择文件夹。

`0327-studio-launchpad-macos-fullscreen.patch` 让 macOS 启动台在进入全屏时收回窗口按钮的预留空间。标题栏和设置页的「返回启动台」按钮随之左移，退出全屏后恢复原位。

`0328-studio-conversation-navigation.patch` 让工作台按最近一次点击切换 Bot 对话。等待新对话显示时，旧对话不可操作。草稿在原页面后台保存，打开失败时可重试。

`0329-studio-sign-in-folder.patch` 让用户在启动台手动导入普通文件夹后，可以在同一窗口登录并继续浏览。即使一次导入多个文件夹，也只有当前浏览的一个会加入登录账号的仓库和工作台。恢复会话或切换账号时不会导入访客历史。

`0331-studio-remote-projects-workbench.patch` 让远程项目在独立的 Steam 窗口或工作台中打开。「最近」里的远程对话在标题前显示项目头像和远程图标。主机短暂断线时，工作台保留已加载的任务和当前选择，重连后更新状态。

`0332-studio-kanban-launch.patch` 让工作台用蓝点标记已打开的看板，用绿点标记运行中的看板。切换项目时看板会继续运行。右键点击看板可以停止运行，停止后可关闭页面并保留工作台入口。

`0333-studio-git-workbench.patch` 在本地 Bot 对话和普通文件夹的标题旁显示 Git 分支与变更数。点击 Git 状态可在右侧查看变更，使用 VS Code 的「源代码管理」暂存和提交文件。点击 Bot 回复中的文件可对比该轮修改。在 Steam 模式或工作台浏览普通文件夹时，也可以根据文件标记找到修改过的文件，右键选择「查看更改」。

`0334-studio-launchpad-fullscreen-close.patch` 在 macOS 上关闭全屏或分屏中的启动台时，先退出全屏再隐藏窗口，避免原位置留下黑屏。退出过程中从托盘重新打开启动台，窗口会保持可见。

`0335-studio-launchpad-tools-performance.patch` 将工作台右侧工具区与原生源代码管理面板改为直接内联挂载，移除固定锚点浮层与双层嵌套布局；保留隐藏态的源代码管理树与提交框并在切离非工作区项目后按租约释放闲置 Git 仓库；打开文件前先展示并完成单次布局，缓存面板尺寸并合批拖动与事件同步，暂停隐藏文件夹监听并移除嵌入式编辑器服务的重复文件监听。

`0336-studio-chat-folder-git.patch` 让使用旧版 CLI 的本地 Bot 对话也能从工作台顶栏打开「源代码管理」。Studio 只读取已加入本地项目列表、且与当前对话保存的工作目录一致的文件夹。

`0337-studio-assistant-entry-conversation.patch` 为工作台右侧的助手传递入口标识。再次从同一个入口打开助手时，可以恢复上次打开的对话。

`0338-studio-native-git-title.patch` 让工作台和 Steam 文件夹顶栏复用 VS Code 的仓库选择器、分支签出和同步命令。多仓库时可以指定仓库或跟随活动编辑器。点击变更文件数仍可打开右侧 Git 工具。

`0339-studio-worktree-folders.patch` 在对话列表右侧标出使用 Git 工作树的对话。顶栏显示原文件夹名和工作树 ID，文件浏览器和右侧工具使用对话实际打开的工作树目录。

`0340-studio-workbench-title-priority.patch` 根据窗口控制按钮之间的可用宽度调整工作台顶栏。空间不足时先收起「SteamHarness Studio」和「用 Bot 打开文件夹」的文字，保留两处图标，避免 Git 同步数与变更文件数重叠。

`0341-studio-git-sync-encoding.patch` 在 Git 同步计数的正则表达式中用 Unicode 转义匹配上下箭头。桌面启动脚本保持单字节编码，顶栏仍显示拉取和推送数量。

`0342-studio-preview-downloads.patch` 在编辑器和启动台的「下载管理」中同步显示预览插件的下载进度。下载或校验时可在「下载管理」中取消任务。取消或失败后，可在原记录上重试。

`0343-studio-builtin-startup-retry.patch` 修复 Studio 更新后首次打开启动台时，助手等内置项目可能不显示的问题。若扩展尚未就绪或读取期间账号信息发生变化，启动台会自动重新读取内置项目。

`0344-studio-bot-tools-file-drop.patch` 修复了桌面工作台中无法将文件或文件夹从右侧工具区拖入 Bot 对话的问题。可一次拖入多项，输入框会保留原有文字并显示引用标签。

`0345-studio-git-config-values.patch` 修复了 Bot 能读取仓库、右侧「源代码管理」却无法打开仓库的问题。桌面扩展宿主启动时会恢复原本为空的 `GIT_CONFIG_VALUE_<序号>`，避免 Git 因缺少配置值而中止。

`0346-studio-git-graph.patch` 在 Bot 对话和文件夹右侧的 Git 工具中增加「提交图」。可以按仓库、分支或标签查看提交历史，选中提交后查看文件差异。筛选不会切换分支。在编辑器中执行「打开 Git 提交图」可用独立标签页查看。

`0347-studio-preview-updates.patch` 在「下载管理」中显示预览插件更新前后的版本。已打开的窗口如果仍在使用旧版，可在「设置」的「文件预览」中查看当前版本和已安装版本。重新加载该窗口后即可使用新版。

`0348-studio-download-history.patch` 在「下载管理」中增加「历史下载」。本机为每个账号保留最近 100 条记录，可按名称或版本搜索，也可按下载状态筛选。移除记录不会删除已下载的文件。

`0349-studio-git-graph-filters.patch` 将提交图的仓库和分支选择器改为紧凑的工具栏按钮。选项较多时可以搜索，当前分支排在组内首位并标有 HEAD。

`0350-studio-tools-files-width.patch` 在工作台右侧的编辑器和文件列表之间增加分隔线。拖动分隔线，或选中后按左右方向键，可调整列表宽度。Studio 会在本机记住宽度，双击分隔线可恢复默认值。

`0351-studio-git-graph-details.patch` 在选中提交的下方展开提交信息和文件树。点击文件可对比这次提交与第一个父提交的内容，点击父提交哈希可跳转到对应行。提交图顶部列出未提交的更改，也可以隐藏远程分支。

`0352-studio-tools-settings-tab.patch` 从工作台右侧工具区打开「设置」时，设置页会显示在工具标签栏下方，左侧对话保持可见。再次打开会回到已有的标签。工作台和 Steam 模式的工具首页与「+」菜单都移除了「登录」，仍可从账号入口登录。

`0353-studio-tools-resize-preview.patch` 拖动工作台右侧工具区的左边缘时，分隔线会跟随指针移动。松开鼠标后，对话和工具区一次调整到新宽度，避免拖动时反复排版造成卡顿。工具区内的文件列表仍可实时调整宽度。
