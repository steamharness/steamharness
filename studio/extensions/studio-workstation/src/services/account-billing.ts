import type { AccountSection, BillingPreview } from '../account-section-types.ts';

type Window = { period: 'daily' | 'weekly' | 'monthly'; used: number; limit: number; resetsAt?: string | null };
export interface PlanEntitlement {
  product: { name: string; kind: 'pack' | 'subscription'; models: string[]; quotaUsd?: number | null };
  status: 'active' | 'exhausted' | 'unavailable' | 'expired' | 'refunded';
  expiresAt: string | null;
  remainingUsd: number | null;
  windows: Window[];
}
export interface OrderOverview {
  orderCount: number;
  paymentCount: number;
  recent: { name: string; kind: string; currency: string; amountCents: number; status: string; createdAt: string }[];
}
interface Snapshot {
  catalog?: { balance: number; checkoutEnabled?: boolean; balanceCreditCnyCents?: number; entitlements?: PlanEntitlement[]; sources?: { balanceAvailable?: boolean }[] };
  summary?: { totalRequests: number; totalTokens: number; totalActualCostUsd: number };
  orders?: OrderOverview;
  stale: boolean;
  failures: string[];
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const detailedDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });

function billingFormat(zh: boolean) {
  const language = zh ? 'zh-CN' : 'en';
  const unavailable = zh ? '暂不可用' : 'Unavailable';
  const yuan = new Intl.NumberFormat(language, { style: 'currency', currency: 'CNY' });
  const money = (value?: number | null, formatter = dollars) =>
    typeof value === 'number' && Number.isFinite(value) ? formatter.format(value) : unavailable;
  const planMoney = (value: number) => money(value, detailedDollars);
  const count = (value?: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString(language) : unavailable;
  const timestamp = new Intl.DateTimeFormat(language, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const date = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? timestamp.format(new Date(value)) : unavailable;
  return { unavailable, money, planMoney, count, date, yuan };
}

function creditConversion(cents: number | undefined, zh: boolean, yuan: Intl.NumberFormat) {
  return cents && Number.isSafeInteger(cents) && cents > 0
    ? (zh ? '$1 余额额度 = ' : '$1 in credits = ') + yuan.format(cents / 100) : undefined;
}

function currentPlans(catalog: Snapshot['catalog']) {
  return catalog?.entitlements?.filter(p => ['active', 'exhausted', 'unavailable'].includes(p.status));
}

function displayPlan(plan: PlanEntitlement, zh: boolean, { planMoney: money, date, unavailable }: ReturnType<typeof billingFormat>): BillingPreview['plans'][number] {
  const limits = zh ? { daily: '每日额度', weekly: '每周额度', monthly: '每月额度' }
    : { daily: 'Daily limit', weekly: 'Weekly limit', monthly: 'Monthly limit' };
  const { product, status } = plan;
  const pack = product.kind === 'pack';
  const kind = pack ? (zh ? '额度包' : 'Credit pack') : (zh ? '月包' : 'Monthly plan');
  const expiry = plan.expiresAt ? (zh ? '到期 ' : 'Expires ') + date(plan.expiresAt) : (zh ? '永久有效' : 'No expiry');
  const missing = status === 'unavailable' || (pack
    ? !product.quotaUsd || !Number.isFinite(product.quotaUsd) || !Number.isFinite(plan.remainingUsd)
    : !Array.isArray(plan.windows) || plan.windows.some(w => !Number.isFinite(w.limit) || !Number.isFinite(w.used)));
  const warning = missing ? unavailable : status === 'exhausted' ? (zh ? '额度已用尽' : 'Quota exhausted') : undefined;
  const meters: AccountSection['meters'] = [];
  // Missing upstream data must not look like zero spend or an uncapped plan.
  if (!missing && pack && product.quotaUsd && plan.remainingUsd != null) {
    const used = Math.max(0, product.quotaUsd - plan.remainingUsd);
    meters.push({ label: zh ? '已用额度' : 'Used credit', value: used,
      max: product.quotaUsd, text: money(used) + ' / ' + money(product.quotaUsd),
      detail: (zh ? '剩余 ' : 'Remaining ') + money(plan.remainingUsd) });
  } else if (!missing && !pack) {
    for (const period of ['daily', 'weekly', 'monthly'] as const) {
      const window = plan.windows.find(w => w.period === period);
      const remaining = window ? money(Math.max(0, window.limit - window.used)) : '';
      meters.push({ label: limits[period], value: window?.used ?? 0, max: window?.limit ?? null,
        text: window ? money(window.used) + ' / ' + money(window.limit) : zh ? '未单独设限' : 'No extra cap',
        detail: window ? (zh ? '剩余 ' : 'Remaining ') + remaining + (window.resetsAt ? (zh ? ' · 重置 ' : ' · Resets ') + date(window.resetsAt) : '') : '',
      });
    }
  }
  return { name: typeof product.name === 'string' ? product.name : kind, kind, expiry, warning, meters };
}

export function accountBillingPreview(catalog: NonNullable<Snapshot['catalog']>, zh: boolean): BillingPreview {
  const format = billingFormat(zh);
  const { money, yuan, unavailable } = format;
  const plans = currentPlans(catalog);
  return {
    balance: money(catalog.balance),
    conversion: creditConversion(catalog.balanceCreditCnyCents, zh, yuan),
    empty: plans?.length ? undefined : !plans ? unavailable : zh ? '暂无生效中的套餐。' : 'No active plans.',
    plans: (plans ?? []).map(plan => displayPlan(plan, zh, format)),
  };
}

// Project only presentation fields. No order, credential, subscription or account
// identifiers reach the settings page. All writes stay in the signed-in browser.
export function accountBillingSections({ catalog, summary, orders, stale, failures }: Snapshot, zh: boolean): AccountSection[] {
  const format = billingFormat(zh);
  const { unavailable, money, count, date, yuan } = format;
  const actions = {
    balance: { id: 'balance', label: zh ? '充值' : 'Top up', icon: 'add' },
    ai: { id: 'ai', label: zh ? '扣费设置' : 'Billing settings', icon: 'settings-gear' },
    owned: { id: 'owned', label: zh ? '查看全部套餐' : 'View all plans', icon: 'link-external' },
    orders: { id: 'orders', label: zh ? '查看全部订单' : 'View all orders', icon: 'link-external' },
    payments: { id: 'payments', label: (zh ? '支付记录' : 'Payment history') + (orders ? ' (' + count(orders.paymentCount) + ')' : ''), icon: 'credit-card' },
    usage: { id: 'usage', label: zh ? '用量明细' : 'Usage details', icon: 'graph' },
  };
  const plans = currentPlans(catalog);
  const conversion = creditConversion(catalog?.balanceCreditCnyCents, zh, yuan);
  const disabledReason = !catalog ? (zh ? '无法读取充值状态，请刷新。' : 'Refresh to check top-up availability.')
    : catalog.checkoutEnabled !== true ? (zh ? '当前服务暂未开放充值。' : 'Top-ups are unavailable on this server.')
    : !catalog.sources?.some(source => source.balanceAvailable === true)
      ? (zh ? '当前没有支持余额扣费的模型。' : 'No models currently support balance billing.') : undefined;
  const balanceLabel = zh ? '账户余额' : 'Account balance';
  const active = count(plans?.filter(plan => plan.status === 'active').length);
  const sections: AccountSection[] = [{
    id: 'overview', title: balanceLabel,
    actions: [{ ...actions.balance, disabledReason }, actions.ai],
    metrics: [{ label: balanceLabel, value: money(catalog?.balance), detail: conversion }],
    warning: !!failures.length, message: failures.join(' ') || undefined,
  }, {
    id: 'usage', title: zh ? '近 30 天用量' : 'Usage · last 30 days', actions: [actions.usage],
    metrics: [
      { label: zh ? '实际费用' : 'Actual cost', value: money(summary?.totalActualCostUsd) },
      { label: zh ? '请求数' : 'Requests', value: count(summary?.totalRequests) },
      { label: zh ? 'Token 数' : 'Tokens', value: count(summary?.totalTokens) },
    ],
  }, {
    id: 'plans', title: zh ? '我的套餐' : 'My plans', actions: [actions.owned],
    summary: plans?.length ? (zh ? `${active} 个可用` : `${active} active`) : undefined,
    message: plans?.length ? undefined : !plans ? unavailable : zh ? '暂无生效中的套餐。' : 'No active plans.',
  }];
  for (const [index, entitlement] of (plans ?? []).entries()) {
    const plan = displayPlan(entitlement, zh, format);
    sections.push({
      id: 'entitlement-' + index, title: plan.name, description: entitlement.product.models.join(', '),
      plan: { kind: entitlement.product.kind, label: plan.kind, expiry: plan.expiry, status: plan.warning ?? (zh ? '生效中' : 'Active') },
      warning: !!plan.warning, meters: plan.meters,
    });
  }
  const states: Record<string, string> = zh
    ? { pending: '待付款', processing: '处理中', completed: '已完成', cancelled: '已取消', expired: '超时关闭', failed: '失败', refunded: '已退款' }
    : { pending: 'Pending', processing: 'Processing', completed: 'Completed', cancelled: 'Cancelled', expired: 'Expired', failed: 'Failed', refunded: 'Refunded' };
  const recentOrders: AccountSection['recentOrders'] = orders?.recent.slice(0, 3).map(order => ({
    kind: order.kind === 'balance_recharge' || order.kind === 'pack' || order.kind === 'project' || order.kind === 'extension' ? order.kind : 'subscription',
    name: order.kind === 'balance_recharge' ? (zh ? '余额充值' : 'Balance top-up') : order.name || unavailable,
    amount: order.currency === 'CNY' && Number.isSafeInteger(order.amountCents) ? yuan.format(order.amountCents / 100) : unavailable,
    status: Object.hasOwn(states, order.status) ? states[order.status]! : unavailable,
    createdAt: date(order.createdAt),
  }));
  const shown = recentOrders?.length ?? 0;
  const total = count(orders?.orderCount);
  const missingOrders = !orders || (!shown && orders.orderCount > 0);
  sections.push({
    id: 'orders', title: zh ? '最近订单' : 'Recent orders', actions: [actions.payments, actions.orders],
    summary: orders && shown > 0 && orders.orderCount > shown ? (zh ? `显示最近 ${shown} 笔，共 ${total} 笔` : `Showing the latest ${shown} of ${total}`) : undefined,
    warning: stale || missingOrders,
    message: missingOrders ? (zh ? '订单摘要暂不可用。' : 'Order summary unavailable.') :
      stale ? (zh ? '订单刷新失败，显示上次结果。' : 'Showing previous orders. Refresh failed.') :
      !shown ? (zh ? '暂无订单。' : 'No orders yet.') : undefined,
    recentOrders,
  });
  return sections;
}
