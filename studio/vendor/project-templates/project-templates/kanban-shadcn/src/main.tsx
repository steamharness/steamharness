import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { AnchorIcon, CalendarDaysIcon, Columns3Icon, GitPullRequestIcon, LayoutDashboardIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  Sidebar, SidebarContent, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader,
  SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarRail, SidebarTrigger, useSidebar,
} from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { TooltipProvider } from '@/components/ui/tooltip';
import { copy, initialTasks, message, type Language, type Status, type Task } from './board-data';
import { TaskColumns, Tasks } from './tasks';
import './index.css';

const Overview = lazy(() => import('./overview'));
const Releases = lazy(() => import('./releases'));
const Schedule = lazy(() => import('./schedule'));

declare global {
  interface Window {
    steamHarnessKanban?: {
      getPresentation(): { mode: string };
      getRuntimeLocale?(): Promise<'en' | 'zh-CN'>;
    };
  }
}

const browserLanguage = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
const icons = { overview: LayoutDashboardIcon, tasks: Columns3Icon, releases: GitPullRequestIcon, schedule: CalendarDaysIcon };
type View = keyof typeof icons;
const views = Object.keys(icons) as View[];
const presentationEvent = 'steamharness:kanban-presentation-change';

function subscribeToPresentation(onChange: () => void) {
  window.addEventListener(presentationEvent, onChange);
  return () => window.removeEventListener(presentationEvent, onChange);
}

function isCardPreview() {
  return window.steamHarnessKanban?.getPresentation().mode === 'card';
}

function WorkspaceSidebar({ language, view, onSelect }: { language: Language; view: View; onSelect: (view: View) => void }) {
  const labels = copy[language];
  const { setOpenMobile } = useSidebar();
  return (
    <Sidebar collapsible="icon" mobileTitle={labels.sidebar}>
      <SidebarHeader className="p-3 group-data-[collapsible=icon]:px-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="brand-mark grid size-8 shrink-0 place-items-center rounded-lg" aria-hidden="true"><AnchorIcon className="size-4" /></span>
          <div className="min-w-0 group-data-[collapsible=icon]:hidden">
            <div className="truncate text-sm font-semibold">{labels.brand}</div>
            <div className="truncate text-xs text-sidebar-foreground/70">{labels.workspace}</div>
          </div>
        </div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>{labels.release}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu aria-label={labels.sidebar}>
              {views.map(value => {
                const Icon = icons[value];
                return (
                  <SidebarMenuItem key={value}>
                    <SidebarMenuButton tooltip={labels.views[value]} isActive={value === view} aria-current={value === view ? 'page' : undefined} onClick={() => {
                      onSelect(value);
                      setOpenMobile(false);
                    }}>
                      <Icon aria-hidden="true" />
                      <span>{labels.views[value]}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarRail aria-label={labels.toggleSidebar} title={labels.toggleSidebar} />
    </Sidebar>
  );
}

function Workspace() {
  const [tasks, setTasks] = useState(initialTasks);
  const [view, setView] = useState<View>('overview');
  const [checks, setChecks] = useState({ browser: true, notes: false });
  const [language, setLanguage] = useState<Language>(browserLanguage);
  const readOnly = useSyncExternalStore(subscribeToPresentation, isCardPreview);
  const labels = copy[language];
  const t = (en: string, zh: string) => message(language, en, zh);
  const headings = {
    overview: { title: labels.release, summary: labels.summary },
    tasks: { title: labels.title, summary: t('Organize launch work by status or browse the task list.', '按状态整理上线工作，或用列表浏览任务。') },
    releases: { title: t('Deployment history', '部署历史'), summary: t('Review staging candidates and production builds.', '检查预发布候选版本和生产构建。') },
    schedule: { title: t('Milestone schedule', '里程碑日程'), summary: t('Review the dates for verification and rollout.', '查看发布验证和上线日期。') },
  };
  const heading = headings[readOnly ? 'tasks' : view];

  useEffect(() => {
    void window.steamHarnessKanban?.getRuntimeLocale?.().then(locale => {
      setLanguage(locale === 'zh-CN' ? 'zh' : 'en');
    }).catch(() => {});
  }, []);

  useEffect(() => {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    document.title = language === 'zh' ? '港湾发布工作台' : 'Harbor Release Workspace';
  }, [language]);

  function moveTask(id: string, status: Status) {
    setTasks(current => current.map(task => task.id === id ? { ...task, status } : task));
  }

  function addTask(task: Omit<Task, 'id' | 'status'>) {
    setTasks(current => {
      const nextId = Math.max(...current.map(item => Number(item.id.slice(3)))) + 1;
      return [...current, { ...task, id: 'HB-' + nextId, status: 'queued' }];
    });
  }

  return (
    <TooltipProvider>
      <SidebarProvider>
        {!readOnly && <WorkspaceSidebar language={language} view={view} onSelect={setView} />}
        <SidebarInset className="min-w-0" data-card-preview={readOnly}>
          {!readOnly && (
            <header className="flex h-12 items-center gap-3 border-b px-4">
              <SidebarTrigger aria-label={labels.toggleSidebar} />
              <span className="text-sm font-medium">{labels.workspace}</span>
              <span className="text-sm text-muted-foreground">/</span>
              <span className="text-sm text-muted-foreground">{labels.views[view]}</span>
            </header>
          )}
          <div className="board-content mx-auto flex w-full max-w-[86rem] flex-col gap-5 px-4 py-6 sm:px-7 sm:py-8">
            <div className="board-heading flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{heading.title}</h1>
                <p className="board-summary mt-1 text-sm text-muted-foreground">{heading.summary}</p>
              </div>
              {!readOnly && view === 'overview' && <Badge variant="outline">{t('Release candidate', '候选版本')}</Badge>}
            </div>
            {readOnly ? <TaskColumns language={language} tasks={tasks} readOnly onMove={moveTask} /> : (
              <Suspense fallback={<Skeleton className="h-60 w-full" role="status" aria-label={t('Loading release view', '正在加载发布页面')} />}>
                {view === 'overview' && <Overview language={language} tasks={tasks} reviewPending={!checks.browser || !checks.notes} onOpen={setView} />}
                {view === 'tasks' && <Tasks language={language} tasks={tasks} onMove={moveTask} onAdd={addTask} />}
                {view === 'releases' && <Releases language={language} checks={checks} onChecksChange={setChecks} />}
                {view === 'schedule' && <Schedule language={language} />}
              </Suspense>
            )}
          </div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Workspace />);
