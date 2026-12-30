import { useState } from 'react';
import { CalendarDaysIcon, SlidersHorizontalIcon } from 'lucide-react';
import { enUS, zhCN } from 'react-day-picker/locale';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { dateLabel, message, milestones, releaseDate, type Language } from './board-data';

export default function Schedule({ language }: { language: Language }) {
  const [date, setDate] = useState<Date>();
  const [includeCompleted, setIncludeCompleted] = useState(true);
  const t = (en: string, zh: string) => message(language, en, zh);
  const visible = milestones.filter(item => includeCompleted || !item.done);
  const selected = visible.filter(item => !date || releaseDate(item.day).toDateString() === date.toDateString());

  return (
    <div className="schedule-panels grid items-start gap-4">
      <Card>
        <CardHeader>
          <CardTitle><h2>{t('Release calendar', '发布日历')}</h2></CardTitle>
          <CardDescription>{t('Select a date to view its milestones.', '选择日期查看当天的里程碑。')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Calendar
            className="p-0"
            mode="single"
            defaultMonth={releaseDate(1)}
            selected={date}
            onSelect={setDate}
            locale={language === 'zh' ? zhCN : enUS}
            modifiers={{ milestone: visible.map(item => releaseDate(item.day)) }}
            modifiersClassNames={{ milestone: 'calendar-milestone' }}
          />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle><h2>{t('Release milestones', '发布里程碑')}</h2></CardTitle>
          <CardDescription>{date ? new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium' }).format(date) : t('February 2027', '2027 年 2 月')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-2">
            <Popover>
              <PopoverTrigger render={<Button variant="outline" size="sm" />}>
                <SlidersHorizontalIcon data-icon="inline-start" />{t('Filters', '筛选')}
              </PopoverTrigger>
              <PopoverContent align="start">
                <Field orientation="horizontal">
                  <FieldLabel htmlFor="include-completed">{t('Show completed milestones', '显示已完成里程碑')}</FieldLabel>
                  <Switch id="include-completed" checked={includeCompleted} onCheckedChange={setIncludeCompleted} />
                </Field>
              </PopoverContent>
            </Popover>
            {date && <Button variant="ghost" size="sm" onClick={() => setDate(undefined)}>{t('Show all dates', '查看全部日期')}</Button>}
          </div>
          {selected.length ? (
            <ul className="divide-y">
              {selected.map(item => (
                <li className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0" key={item.day}>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">{dateLabel(language, item.day)}</span>
                    <span className="font-medium">{item.title[language]}</span>
                    <span className="text-sm text-muted-foreground">{item.detail[language]}</span>
                  </div>
                  <Badge variant={item.done ? 'secondary' : 'outline'}>{item.done ? t('Done', '已完成') : t('Planned', '待执行')}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon"><CalendarDaysIcon /></EmptyMedia>
                <EmptyDescription>{t('No milestones on this date.', '当天没有里程碑。')}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
