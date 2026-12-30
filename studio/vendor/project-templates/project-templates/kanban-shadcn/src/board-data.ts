export const statuses = ['queued', 'active', 'done'] as const;
export type Status = typeof statuses[number];
export type Language = 'en' | 'zh';
type Localized = Record<Language, string>;

export function message(language: Language, en: string, zh: string) {
  return language === 'zh' ? zh : en;
}

export const areas = {
  docs: { en: 'Docs', zh: '文档' },
  release: { en: 'Release', zh: '发布' },
  design: { en: 'Design', zh: '设计' },
  qa: { en: 'QA', zh: '测试' },
  engineering: { en: 'Engineering', zh: '研发' },
};
export type Area = keyof typeof areas;

export interface Task {
  id: string;
  status: Status;
  area: Area;
  title: Localized;
  detail: Localized;
}

export const initialTasks: Task[] = [
  {
    id: 'HB-28', status: 'queued', area: 'docs',
    title: { en: 'Refresh the quickstart', zh: '更新快速入门' },
    detail: { en: 'Use the new workspace screenshots in the setup guide.', zh: '在安装指南中换上新的工作区截图。' },
  },
  {
    id: 'HB-31', status: 'queued', area: 'release',
    title: { en: 'Draft the release notes', zh: '起草发布日志' },
    detail: { en: 'Summarize the new workspace and its migration steps.', zh: '整理新工作区的变化和迁移步骤。' },
  },
  {
    id: 'HB-24', status: 'active', area: 'design',
    title: { en: 'Polish the empty states', zh: '打磨空状态' },
    detail: { en: 'Review the first-run screens with sample data removed.', zh: '移除示例数据后检查首次运行的界面。' },
  },
  {
    id: 'HB-27', status: 'active', area: 'qa',
    title: { en: 'Check the tablet layout', zh: '检查平板布局' },
    detail: { en: 'Test the board in landscape and portrait orientations.', zh: '分别测试横屏和竖屏下的看板。' },
  },
  {
    id: 'HB-16', status: 'done', area: 'engineering',
    title: { en: 'Build the offline preview', zh: '构建离线预览' },
    detail: { en: 'Package the page, styles and fonts as local assets.', zh: '将页面、样式和字体打包为本地资源。' },
  },
  {
    id: 'HB-19', status: 'done', area: 'qa',
    title: { en: 'Review keyboard navigation', zh: '检查键盘操作' },
    detail: { en: 'Verify focus order through the sidebar and task menus.', zh: '验证侧栏和任务菜单里的焦点顺序。' },
  },
];

export const deployments = [
  {
    id: 'DEP-104', version: '1.4.0-rc.2', environment: 'staging',
    state: 'review', owner: 'Jules Park', initials: 'JP', day: 10,
    note: { en: 'This build includes the offline preview and a revised onboarding flow.', zh: '这次构建包含离线预览和更新后的引导流程。' },
  },
  {
    id: 'DEP-103', version: '1.4.0-rc.1', environment: 'staging',
    state: 'passed', owner: 'Sam Lee', initials: 'SL', day: 8,
    note: { en: 'The first release candidate cleared browser and accessibility checks.', zh: '首个候选版本已通过浏览器和无障碍检查。' },
  },
  {
    id: 'DEP-098', version: '1.3.2', environment: 'production',
    state: 'passed', owner: 'Ari Chen', initials: 'AC', day: 4,
    note: { en: 'The current production version contains the sign-in fixes.', zh: '当前生产版本包含登录修复。' },
  },
] as const;

export const milestones = [
  { day: 10, done: true, title: { en: 'Candidate build', zh: '候选版本构建' }, detail: { en: 'Publish the candidate to staging.', zh: '将候选版本发布到预发布环境。' } },
  { day: 12, done: false, title: { en: 'Release review', zh: '发布审查' }, detail: { en: 'Review browser checks and approve the release notes.', zh: '审阅浏览器检查结果并确认发布日志。' } },
  { day: 16, done: false, title: { en: 'Production rollout', zh: '生产发布' }, detail: { en: 'Roll out the build and monitor sign-in and preview errors.', zh: '发布新构建，观察登录与预览错误。' } },
];

export function releaseDate(day: number) {
  return new Date(2027, 1, day);
}

export function dateLabel(language: Language, day: number) {
  return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en', { month: 'short', day: 'numeric' }).format(releaseDate(day));
}

export const copy = {
  en: {
    brand: 'Harbor', sidebar: 'Release navigation', toggleSidebar: 'Toggle release navigation',
    workspace: 'Release workspace', release: 'Harbor 1.4', title: 'Release checklist',
    views: { overview: 'Overview', tasks: 'Tasks', releases: 'Deployments', schedule: 'Milestones' },
    summary: 'Track the work for the Harbor 1.4 launch.',
    names: { queued: 'To do', active: 'In progress', done: 'Done' },
    progress: (done: number, total: number) => `${done} of ${total} complete`,
    taskMenu: (id: string) => `Actions for ${id}`, move: 'Move to', empty: 'No tasks in this column.',
  },
  zh: {
    brand: '港湾', sidebar: '发布工作台导航', toggleSidebar: '切换发布工作台导航',
    workspace: '发布工作台', release: '港湾 1.4', title: '发布清单',
    views: { overview: '总览', tasks: '任务', releases: '部署记录', schedule: '里程碑' },
    summary: '跟踪港湾 1.4 上线前的准备工作。',
    names: { queued: '待开始', active: '进行中', done: '已完成' },
    progress: (done: number, total: number) => `已完成 ${done}/${total} 项`,
    taskMenu: (id: string) => `${id} 的任务操作`, move: '移动到', empty: '此列暂无任务。',
  },
};
