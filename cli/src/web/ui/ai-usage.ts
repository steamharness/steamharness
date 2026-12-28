import { locale, t } from '../localization';
import type { SystemAiUsage } from '../workflow-auth-client';

type Subscription = NonNullable<SystemAiUsage['groups'][number]['subscription']>;
export function usageAmount(value: number): string {
  return value != null && Number.isFinite(Number(value)) ? `$${Math.max(0, Number(value)).toFixed(2)}` : t("Not available");
}

export function usagePeriods(subscription: Subscription) {
  const labels = { daily: t("Daily"), weekly: t("Weekly"), monthly: t("Monthly") };
  return (['daily', 'weekly', 'monthly'] as const).map(period => {
    const rawUsed = subscription[`${period}UsageUsd`], rawLimit = subscription[`${period}LimitUsd`];
    const used = Number.isFinite(Number(rawUsed)) && rawUsed != null ? Math.max(0, Number(rawUsed)) : undefined;
    const limit = rawLimit === null ? null : Number.isFinite(Number(rawLimit)) && rawLimit !== undefined ? Math.max(0, Number(rawLimit)) : undefined;
    const ratio = used !== undefined && limit !== null && limit !== undefined ? limit > 0 ? used / limit : 1 : undefined;
    return { period, label: labels[period], used, limit, ratio,
      status: ratio === undefined ? '' : ratio >= 1 ? 'exhausted' : ratio >= .8 ? 'near-limit' : '',
      remaining: used !== undefined && limit !== null && limit !== undefined ? Math.max(0, limit - used) : undefined };
  });
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function expiry(value?: string | null): string {
  if (value === null) return t('No expiry');
  if (!value || !Number.isFinite(Date.parse(value))) return t('Not available');
  return t('Expires {0}', new Date(value).toLocaleDateString(locale()));
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const detailedDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });

export function accountUsage(data: SystemAiUsage): DocumentFragment {
  const body = document.createDocumentFragment();
  const balance = node('div', 'usage-balance');
  balance.append(node('span', '', t('Account balance')), node('strong', '', Number.isFinite(data.balance) ? dollars.format(data.balance) : t('Not available')));
  const cents = data.balanceCreditCnyCents;
  if (cents && Number.isSafeInteger(cents) && cents > 0) {
    const conversion = new Intl.NumberFormat(locale(), { style: 'currency', currency: 'CNY' }).format(cents / 100);
    balance.append(node('small', '', t('$1 in credits = {0}', conversion)));
  }
  body.append(balance);

  if (data.sources?.length) {
    const section = node('section', 'usage-breakdown');
    const list = node('dl', 'usage-rows');
    for (const source of data.sources) {
      const row = node('div', 'usage-row');
      row.append(node('dt', '', source.model), node('dd', '', source.balance ? t('Account balance') : source.name || t('No available quota')));
      list.append(row);
    }
    section.append(node('h3', '', t('Billing by model')), list);
    body.append(section);
  }

  const plans = data.groups.filter(group => group.subscriptionType === 'subscription' && group.subscription?.status === 'active');
  if (!plans.length && !data.packs?.length) body.append(node('p', 'usage-status', t('No active subscriptions')));
  for (const plan of plans) {
    const subscription = plan.subscription!;
    const section = node('section', 'usage-plan');
    const title = node('h3', '', plan.name);
    if (subscription.expiresAt !== undefined) title.append(node('small', '', expiry(subscription.expiresAt)));
    section.append(title);
    for (const period of usagePeriods(subscription)) {
      const row = node('div', 'usage-period');
      row.dataset.status = period.status;
      const heading = node('div', 'usage-period-heading');
      heading.append(node('span', '', period.label));
      const amount = node('div', 'usage-period-amount');
      const used = period.used === undefined ? t('Not available') : usageAmount(period.used);
      amount.append(node('strong', '', used));
      if (period.limit != null) amount.append(node('span', '', '/ ' + usageAmount(period.limit)));
      row.append(heading, amount);
      if (period.ratio !== undefined) {
        heading.append(node('strong', '', Math.round(period.ratio * 100) + '%'));
        const progress = node('progress', '');
        progress.max = 1; progress.value = Math.min(1, period.ratio);
        progress.ariaLabel = t('{0} usage', period.label);
        row.append(progress);
      }
      const detail = period.limit === null ? t('No extra cap') : period.status === 'exhausted' ? t('Limit reached')
        : period.remaining === undefined ? t('Not available') : t('{0} remaining', usageAmount(period.remaining));
      row.append(node('span', 'usage-period-remaining', detail));
      section.append(row);
    }
    body.append(section);
  }

  if (data.packs?.length) {
    const section = node('section', 'usage-breakdown');
    const list = node('dl', 'usage-rows');
    for (const pack of data.packs) {
      const row = node('div', 'usage-row');
      const name = node('dt', '', pack.name);
      name.append(node('small', '', expiry(pack.expiresAt)));
      const remaining = Number.isFinite(pack.remainingUsd) ? t('{0} remaining', detailedDollars.format(pack.remainingUsd)) : t('Not available');
      row.append(name, node('dd', 'usage-credit', remaining));
      list.append(row);
    }
    section.append(node('h3', '', t('Credit packs')), list);
    body.append(section);
  }
  return body;
}
