import { useState } from 'react';
import { CircleCheckIcon, CircleDashedIcon, CircleDotIcon, Columns3Icon, EllipsisIcon, ListIcon, PlusIcon, SearchIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Empty, EmptyDescription, EmptyHeader } from '@/components/ui/empty';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { areas, copy, message, statuses, type Area, type Language, type Status, type Task } from './board-data';

type MoveTask = (id: string, status: Status) => void;
type NewTask = Omit<Task, 'id' | 'status'>;
const statusIcons = { queued: CircleDashedIcon, active: CircleDotIcon, done: CircleCheckIcon };

function TaskMenu({ language, task, onMove }: { language: Language; task: Task; onMove: MoveTask }) {
  const labels = copy[language];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" aria-label={labels.taskMenu(task.id)} />}>
        <EllipsisIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{labels.move}</DropdownMenuLabel>
          {statuses.filter(status => status !== task.status).map(status => (
            <DropdownMenuItem key={status} onClick={() => onMove(task.id, status)}>
              {labels.names[status]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TaskColumns({ language, tasks, readOnly = false, onMove }: {
  language: Language; tasks: Task[]; readOnly?: boolean; onMove: MoveTask;
}) {
  const labels = copy[language];
  return (
    <div className="board-columns">
      {statuses.map(status => {
        const items = tasks.filter(task => task.status === status);
        const Icon = statusIcons[status];
        return (
          <section className="board-column flex min-w-0 flex-col gap-3 rounded-xl p-3" key={status} aria-labelledby={`column-${status}`} data-status={status}>
            <div className="flex items-center gap-2">
              <Icon className="status-icon size-4 shrink-0" aria-hidden="true" />
              <h2 className="flex-1 text-sm font-semibold" id={`column-${status}`}>{labels.names[status]}</h2>
              <Badge variant="outline" className="tabular-nums">{items.length}</Badge>
            </div>
            {items.map(task => (
              <Card size="sm" className="task-card" key={task.id}>
                <CardHeader>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium tabular-nums text-muted-foreground">{task.id}</span>
                    <Badge variant="secondary">{areas[task.area][language]}</Badge>
                  </div>
                  <CardTitle><h3 className="break-words">{task.title[language]}</h3></CardTitle>
                  {!readOnly && <CardAction><TaskMenu language={language} task={task} onMove={onMove} /></CardAction>}
                </CardHeader>
                {!readOnly && task.detail[language] && (
                  <CardContent className="break-words text-xs leading-relaxed text-muted-foreground">{task.detail[language]}</CardContent>
                )}
              </Card>
            ))}
            {items.length === 0 && <p className="p-2 text-sm text-muted-foreground">{labels.empty}</p>}
          </section>
        );
      })}
    </div>
  );
}

function AddTask({ language, onAdd }: { language: Language; onAdd: (task: NewTask) => void }) {
  const t = (en: string, zh: string) => message(language, en, zh);
  const [open, setOpen] = useState(false);
  const [area, setArea] = useState<Area>('release');
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const areaOptions = (Object.keys(areas) as Area[]).map(value => ({ value, label: areas[value][language] }));

  function save() {
    if (!title.trim()) return;
    onAdd({ area, title: { en: title.trim(), zh: title.trim() }, detail: { en: detail.trim(), zh: detail.trim() } });
    setTitle('');
    setDetail('');
    setArea('release');
    setOpen(false);
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button />}>
        <PlusIcon data-icon="inline-start" />{t('New task', '新建任务')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('Add a release task', '添加发布任务')}</DialogTitle>
          <DialogDescription>{t('The task starts in To do.', '新任务会加入待开始列。')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="task-title">{t('Title', '标题')}</FieldLabel>
              <Input id="task-title" required maxLength={100} value={title} onChange={event => setTitle(event.target.value)} onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  save();
                }
              }} />
            </Field>
            <Field>
              <FieldLabel htmlFor="task-area">{t('Area', '领域')}</FieldLabel>
              <Select items={areaOptions} value={area} onValueChange={value => { if (value) setArea(value); }}>
                <SelectTrigger id="task-area"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {areaOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="task-detail">{t('Details', '详情')}</FieldLabel>
              <Textarea id="task-detail" rows={3} maxLength={250} value={detail} onChange={event => setDetail(event.target.value)} />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{t('Cancel', '取消')}</DialogClose>
            <Button onClick={save} disabled={!title.trim()}>{t('Add task', '添加任务')}</Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function Tasks({ language, tasks, onMove, onAdd }: {
  language: Language; tasks: Task[]; onMove: MoveTask; onAdd: (task: NewTask) => void;
}) {
  const [query, setQuery] = useState('');
  const t = (en: string, zh: string) => message(language, en, zh);
  const search = query.trim().toLowerCase();
  const filtered = tasks.filter(task => [task.id, task.title[language], areas[task.area][language]].some(value => value.toLowerCase().includes(search)));
  return (
    <Tabs defaultValue="board" className="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="board"><Columns3Icon />{t('Board', '看板')}</TabsTrigger>
          <TabsTrigger value="table"><ListIcon />{t('List', '列表')}</TabsTrigger>
        </TabsList>
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="w-44">
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput aria-label={t('Search tasks', '搜索任务')} placeholder={t('Search tasks', '搜索任务')} value={query} onChange={event => setQuery(event.target.value)} />
          </InputGroup>
          <AddTask language={language} onAdd={task => { onAdd(task); setQuery(''); }} />
        </div>
      </div>
      {filtered.length === 0 ? (
        <Empty className="border"><EmptyHeader><EmptyDescription>{t('No tasks match your search.', '没有符合搜索条件的任务。')}</EmptyDescription></EmptyHeader></Empty>
      ) : (
        <>
          <TabsContent value="board"><TaskColumns language={language} tasks={filtered} onMove={onMove} /></TabsContent>
          <TabsContent value="table">
            <Card className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>{t('Task', '任务')}</TableHead>
                  <TableHead>{t('Area', '领域')}</TableHead>
                  <TableHead>{t('Status', '状态')}</TableHead>
                  <TableHead><span className="sr-only">{t('Actions', '操作')}</span></TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {filtered.map(task => (
                    <TableRow key={task.id}>
                      <TableCell className="min-w-44 whitespace-normal"><span className="mr-2 text-xs text-muted-foreground">{task.id}</span>{task.title[language]}</TableCell>
                      <TableCell><Badge variant="secondary">{areas[task.area][language]}</Badge></TableCell>
                      <TableCell>{copy[language].names[task.status]}</TableCell>
                      <TableCell className="text-right"><TaskMenu language={language} task={task} onMove={onMove} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          </TabsContent>
        </>
      )}
    </Tabs>
  );
}
