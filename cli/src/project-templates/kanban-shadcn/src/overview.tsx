import { ArrowRightIcon, CircleCheckIcon, GitPullRequestIcon, ListChecksIcon } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { copy, dateLabel, deployments, message, milestones, type Language, type Task } from './board-data';

const verification = [
  { day: 4, run: 12, passed: 8 },
  { day: 5, run: 19, passed: 13 },
  { day: 6, run: 22, passed: 14 },
  { day: 7, run: 24, passed: 19 },
  { day: 8, run: 31, passed: 24 },
  { day: 9, run: 33, passed: 29 },
  { day: 10, run: 36, passed: 32 },
];

export default function Overview({ language, tasks, reviewPending, onOpen }: {
  language: Language;
  tasks: Task[];
  reviewPending: boolean;
  onOpen: (view: 'tasks' | 'releases' | 'schedule') => void;
}) {
  const t = (en: string, zh: string) => message(language, en, zh);
  const complete = tasks.filter(task => task.status === 'done').length;
  const active = tasks.filter(task => task.status === 'active').length;
  const review = reviewPending ? deployments.filter(deployment => deployment.state === 'review').length : 0;
  const chartConfig = {
    run: { label: t('Checks run', '已运行'), color: 'var(--status-active)' },
    passed: { label: t('Passed', '已通过'), color: 'var(--status-done)' },
  };

  return (
    <>
      <div className="overview-metrics grid gap-4">
        <Card>
          <CardHeader>
            <CardDescription><CircleCheckIcon className="mr-2 inline size-4" />{t('Tasks complete', '已完成任务')}</CardDescription>
            <CardTitle className="text-2xl font-semibold tabular-nums">{complete} / {tasks.length}</CardTitle>
          </CardHeader>
          <CardContent>
            <Progress value={complete / tasks.length * 100} aria-label={copy[language].progress(complete, tasks.length)} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription><ListChecksIcon className="mr-2 inline size-4" />{t('Tasks in progress', '进行中任务')}</CardDescription>
            <CardTitle className="text-2xl font-semibold tabular-nums">{active}</CardTitle>
          </CardHeader>
          <CardContent>
            <Button variant="link" className="-ml-2" size="sm" onClick={() => onOpen('tasks')}>
              {t('Open task board', '查看任务看板')}<ArrowRightIcon data-icon="inline-end" />
            </Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription><GitPullRequestIcon className="mr-2 inline size-4" />{t('Deployments in review', '待审部署')}</CardDescription>
            <CardTitle className="text-2xl font-semibold tabular-nums">{review}</CardTitle>
          </CardHeader>
          <CardContent>
            <Button variant="link" className="-ml-2" size="sm" onClick={() => onOpen('releases')}>
              {t('Review deployments', '查看部署记录')}<ArrowRightIcon data-icon="inline-end" />
            </Button>
          </CardContent>
        </Card>
      </div>
      <div className="overview-panels grid min-w-0 items-start gap-4">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle><h2>{t('Verification trend', '验证趋势')}</h2></CardTitle>
            <CardDescription>{t('Checks run against the Harbor 1.4 candidate builds.', '港湾 1.4 候选版本的验证记录。')}</CardDescription>
          </CardHeader>
          <CardContent>
            <ChartContainer config={chartConfig} className="aspect-auto h-60 w-full" aria-label={t('Verification trend', '验证趋势')}>
              <AreaChart data={verification.map(item => ({ ...item, date: dateLabel(language, item.day) }))} accessibilityLayer margin={{ left: 0, right: 8 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={18} />
                <YAxis width={28} tickLine={false} axisLine={false} allowDecimals={false} />
                <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
                <ChartLegend content={<ChartLegendContent />} />
                <Area type="monotone" dataKey="run" stroke="var(--color-run)" fill="var(--color-run)" fillOpacity={0.12} strokeWidth={2} isAnimationActive={false} />
                <Area type="monotone" dataKey="passed" stroke="var(--color-passed)" fill="var(--color-passed)" fillOpacity={0.17} strokeWidth={2} isAnimationActive={false} />
              </AreaChart>
            </ChartContainer>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle><h2>{t('Release milestones', '发布里程碑')}</h2></CardTitle>
            <CardDescription>{t('Candidate build, review and production rollout.', '跟踪候选构建、发布审查和生产发布。')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <ul className="flex flex-col gap-3">
              {milestones.map(item => (
                <li className="flex items-center justify-between gap-2" key={item.day}>
                  <div className="min-w-0">
                    <div className="font-medium">{item.title[language]}</div>
                    <div className="text-xs text-muted-foreground">{dateLabel(language, item.day)}</div>
                  </div>
                  <Badge variant={item.done ? 'secondary' : 'outline'}>{item.done ? t('Done', '已完成') : t('Planned', '待执行')}</Badge>
                </li>
              ))}
            </ul>
            <Separator />
            <Button variant="outline" size="sm" className="self-start" onClick={() => onOpen('schedule')}>
              {t('Open calendar', '查看日历')}<ArrowRightIcon data-icon="inline-end" />
            </Button>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
