import { useState } from 'react';
import { ArrowUpRightIcon, InfoIcon } from 'lucide-react';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { dateLabel, deployments, message, type Language } from './board-data';

const environments = ['all', 'staging', 'production'] as const;
type Environment = typeof environments[number];
type Deployment = typeof deployments[number];

type ReleaseChecks = { browser: boolean; notes: boolean };

export default function Releases({ language, checks, onChecksChange }: {
  language: Language;
  checks: ReleaseChecks;
  onChecksChange: (checks: ReleaseChecks) => void;
}) {
  const [environment, setEnvironment] = useState<Environment>('all');
  const [selected, setSelected] = useState<Deployment>();
  const t = (en: string, zh: string) => message(language, en, zh);
  const names = { all: t('All environments', '全部环境'), staging: t('Staging', '预发布'), production: t('Production', '生产') };
  const filtered = deployments.filter(item => environment === 'all' || item.environment === environment);

  function deploymentStatus(item: Deployment) {
    if (item.state === 'passed') return t('Passed', '已通过');
    return checks.browser && checks.notes ? t('Ready', '已就绪') : t('In review', '审核中');
  }

  return (
    <>
      <ToggleGroup className="flex-wrap" variant="outline" value={[environment]} onValueChange={([value]) => {
        setEnvironment(environments.find(option => option === value) ?? 'all');
      }} aria-label={t('Environment filter', '环境筛选')}>
        {environments.map(value => <ToggleGroupItem value={value} key={value}>{names[value]}</ToggleGroupItem>)}
      </ToggleGroup>
      <Card className="gap-4">
        <CardHeader>
          <CardTitle><h2>{t('Deployments', '部署记录')}</h2></CardTitle>
          <CardDescription>{t('Open a build to see its verification and rollback notes.', '打开一条记录即可查看验证和回滚说明。')}</CardDescription>
        </CardHeader>
        <Table>
          <TableHeader><TableRow>
            <TableHead>{t('Build', '构建')}</TableHead>
            <TableHead>{t('Environment', '环境')}</TableHead>
            <TableHead>{t('Owner', '负责人')}</TableHead>
            <TableHead>{t('Status', '状态')}</TableHead>
            <TableHead>{t('Date', '日期')}</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {filtered.map(item => (
              <TableRow key={item.id}>
                <TableCell>
                  <Button variant="link" size="sm" onClick={() => setSelected(item)}>
                    {item.version}<ArrowUpRightIcon data-icon="inline-end" />
                  </Button>
                </TableCell>
                <TableCell>{names[item.environment]}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <Avatar className="size-6"><AvatarFallback className="text-[10px]">{item.initials}</AvatarFallback></Avatar>
                    {item.owner}
                  </div>
                </TableCell>
                <TableCell><Badge variant={item.state === 'passed' ? 'secondary' : 'outline'}>{deploymentStatus(item)}</Badge></TableCell>
                <TableCell className="text-muted-foreground">{dateLabel(language, item.day)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      <Sheet open={selected !== undefined} onOpenChange={open => { if (!open) setSelected(undefined); }}>
        {selected && (
          <SheetContent className="overflow-y-auto">
            <SheetHeader>
              <SheetTitle>{selected.version}</SheetTitle>
              <SheetDescription>{selected.id} · {names[selected.environment]} · {selected.owner}</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-4 px-4 pb-4">
              <Alert>
                <InfoIcon />
                <AlertTitle>{deploymentStatus(selected)}</AlertTitle>
                <AlertDescription>{selected.note[language]}</AlertDescription>
              </Alert>
              <Accordion defaultValue={['verification']}>
                <AccordionItem value="verification">
                  <AccordionTrigger>{t('Preflight verification', '发布前验证')}</AccordionTrigger>
                  <AccordionContent>
                    {selected.state === 'review' ? (
                      <FieldGroup className="gap-3">
                        <Field orientation="horizontal">
                          <Checkbox id="release-browser" checked={checks.browser} onCheckedChange={browser => onChecksChange({ ...checks, browser })} />
                          <FieldLabel htmlFor="release-browser">{t('Browser checks complete', '浏览器检查完成')}</FieldLabel>
                        </Field>
                        <Field orientation="horizontal">
                          <Checkbox id="release-notes" checked={checks.notes} onCheckedChange={notes => onChecksChange({ ...checks, notes })} />
                          <FieldLabel htmlFor="release-notes">{t('Release notes approved', '发布日志已确认')}</FieldLabel>
                        </Field>
                      </FieldGroup>
                    ) : t('Browser checks and release notes passed review.', '浏览器检查和发布日志已通过审查。')}
                  </AccordionContent>
                </AccordionItem>
                <AccordionItem value="rollback">
                  <AccordionTrigger>{t('Rollback plan', '回滚方案')}</AccordionTrigger>
                  <AccordionContent>
                    {t('The runbook keeps the previous approved build available for a rollback.', '发布手册保留上一个已通过审查的构建用于回滚。')}
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </div>
          </SheetContent>
        )}
      </Sheet>
    </>
  );
}
