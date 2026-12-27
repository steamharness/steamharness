import { locale, t } from '../localization';
import { describeRunArguments, formatArgumentValue } from '../workflow-arguments';
import type { Field } from '../workflow-types';
import type { RunRecord } from '../workflow-workspace';

export type HistoryRun = Pick<RunRecord, 'id' | 'title' | 'status' | 'createdAt' | 'entrypointId' | 'pinnedAt'> & { argumentPreview?: string };

const startTime = new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const startDate = new Intl.DateTimeFormat(locale(), { month: '2-digit', day: '2-digit' });
const fullDate = new Intl.DateTimeFormat(locale(), { dateStyle: 'short', timeStyle: 'medium' });

export function renderRunSubtitle(button: HTMLButtonElement, run: HistoryRun, fallback?: string): void {
  let subtitle = button.querySelector<HTMLElement>('.run-subtitle');
  if (!subtitle) {
    subtitle = document.createElement('span');
    subtitle.className = 'run-subtitle';
    subtitle.append(document.createElement('span'), document.createElement('time'));
    button.append(subtitle);
  }
  const date = new Date(run.createdAt);
  const valid = Number.isFinite(date.getTime());
  const start = !valid ? '' : date.toDateString() === new Date().toDateString()
    ? startTime.format(date) : startDate.format(date) + ' ' + startTime.format(date).slice(0, 5);
  const preview = run.argumentPreview ?? fallback;
  const text = preview === undefined ? run.entrypointId ?? '' : preview || t('No arguments passed');
  if (subtitle.firstElementChild!.textContent !== text) subtitle.firstElementChild!.textContent = text;
  if (subtitle.lastElementChild!.textContent !== start) subtitle.lastElementChild!.textContent = start;
  button.title = [run.title, text, valid && fullDate.format(date)].filter(Boolean).join('\n');
  button.ariaLabel = [button.ariaLabel || run.title, text, start].filter(Boolean).join(' · ');
}

export function renderRunInput(run: RunRecord, fields: Field[]): string {
  const panel = document.getElementById('run-input') as HTMLDetailsElement;
  const { args, rows, preview } = describeRunArguments(run.args, fields);
  const json = JSON.stringify(args, null, 2);
  panel.open = false;
  document.getElementById('run-input-preview')!.textContent = preview || t('No arguments passed');
  const parameters = document.getElementById('run-arguments')!;
  parameters.replaceChildren();
  parameters.hidden = !rows.length;
  const add = (list: HTMLElement, name: string, value: string, label?: string) => {
    const key = document.createElement('dt'), content = document.createElement('dd');
    key.textContent = name;
    if (label && label !== name) {
      const caption = document.createElement('small');
      caption.textContent = label;
      key.append(caption);
    }
    content.textContent = value;
    list.append(key, content);
  };
  for (const row of rows) add(parameters, row.name, formatArgumentValue(row.value), row.label);
  const meta = document.getElementById('run-identity')!;
  meta.replaceChildren();
  if (run.entrypointId) add(meta, t('Workflow entrypoint'), run.entrypointId);
  if (run.inputMode) add(meta, t('Parameter mode'), run.inputMode === 'raw' ? 'JSON' : t('Form'));
  if (run.schedule) add(meta, t('Schedule'), run.schedule.scheduleName);
  if (run.entryRequest) add(meta, t('Calling entry'), run.entryRequest.sourceEntryId);
  if (run.rerunOf) add(meta, t('Rerun of'), run.rerunOf);
  add(meta, t('Run ID'), run.id);
  const raw = document.getElementById('run-args-json') as HTMLDetailsElement;
  raw.hidden = !args.length;
  raw.open = false;
  document.getElementById('run-args-text')!.textContent = json;
  document.getElementById('run-input-masked')!.hidden = !json.includes('[redacted]');
  return preview;
}
