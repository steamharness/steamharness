import { accountBillingPreview, accountBillingSections, type OrderOverview, type PlanEntitlement } from './account-billing.ts';
import { createHash } from "node:crypto";
import { readModelDisplay } from './model-display.ts';
import type { AccountSection, AccountSectionConnection, AccountSectionProvider } from "../account-section-types.ts";
import type { VscodeLike } from "./vscode-types.ts";

interface ModelCatalog {
  credentials: { name: string; platform: string; models: string[]; defaultModelId: string | null }[];
  warnings: { name: string; code: string }[];
}

export interface SystemAiCatalog {
  checkoutEnabled?: boolean;
  balance: number;
  balanceCreditCnyCents?: number;
  entitlements?: PlanEntitlement[];
  packs?: { id: string; name: string; remainingUsd: number; expiresAt: string | null }[];
  sources?: { model: string; name: string | null; balance: boolean; balanceAvailable?: boolean }[];
  groups: {
    groupId: number; name: string; platform: string; status: string; subscriptionType: string;
    effectiveDefaultModelId?: string | null;
    balanceUsage?: { todayUsd: number; last30DaysUsd: number; totalUsd: number };
    subscription?: {
      status: string; expiresAt?: string;
      dailyLimitUsd: number | null; dailyUsageUsd: number; dailyRemainingUsd: number | null;
      weeklyLimitUsd: number | null; weeklyUsageUsd: number; weeklyRemainingUsd: number | null;
      monthlyLimitUsd: number | null; monthlyUsageUsd: number; monthlyRemainingUsd: number | null;
    };
  }[];
}

interface UsagePage {
  summary: { totalRequests: number; totalTokens: number; totalActualCostUsd: number };
}

export function createSystemAiAccountProvider(vscode: { env: VscodeLike["env"]; Uri: Pick<VscodeLike["Uri"], "parse"> }, fetcher: typeof fetch = fetch): AccountSectionProvider {
  const zh = vscode.env.language.toLowerCase().startsWith("zh");
  const language = zh ? "zh-CN" : "en";
  const copy = aiCopy(zh);
  const summaryMoney = new Intl.NumberFormat(language, { style: "currency", currency: "USD" }).format;
  const money = new Intl.NumberFormat(language, { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format;
  const integer = (value: number): string => new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(value);
  const actions = {
    ai: { id: "ai", label: copy.manageAi, icon: "settings-gear" },
    usage: { id: "usage", label: copy.usageDetails, icon: "link-external" },
    orders: { id: "orders", label: copy.orders, icon: "link-external" },
    payments: { id: "payments", label: zh ? "支付记录" : "Payment history", icon: "link-external" },
  };
  let cached: { key: string; orders?: OrderOverview; catalog?: SystemAiCatalog; summary?: UsagePage["summary"]; models?: ModelCatalog } | undefined;
  const accountKey = (connection: AccountSectionConnection) =>
    createHash("sha256").update(connection.serverUrl).update("\0").update(connection.accessToken).digest("hex");
  let preview: { key: string; at: number; signal: AbortSignal; catalog: Promise<SystemAiCatalog> } | undefined;
  return {
    id: "system-ai",
    title: copy.title,
    icon: "sparkle",
    async loadBillingPreview(connection, signal) {
      const read = {
        key: accountKey(connection), at: Date.now(), signal,
        catalog: request<SystemAiCatalog>(connection, '/api/ai/usage', signal, language, fetcher),
      };
      preview = read;
      try {
        const catalog = await read.catalog;
        signal.throwIfAborted();
        read.at = Date.now();
        return accountBillingPreview(catalog, zh);
      } catch (error) {
        if (preview === read) preview = undefined;
        throw error;
      }
    },
    async load(connection, signal, showInitial) {
      const base = serverUrl(connection.serverUrl);
      const key = accountKey(connection);
      const previous = cached?.key === key ? cached : undefined;
      // Reuse a fresh avatar read only on first open. Focus changes and account
      // switches invalidate its signal, and explicit refreshes always go online.
      const shared = showInitial && preview?.key === key && !preview.signal.aborted && Date.now() - preview.at < 30_000
        ? preview : undefined;
      preview = undefined;
      const readCatalog = async () => {
        if (shared) {
          try {
            const catalog = await shared.catalog;
            if (!shared.signal.aborted) return catalog;
          } catch (error) {
            if (!shared.signal.aborted) throw error;
          }
          // Leaving the window can cancel a hover without closing settings.
          signal.throwIfAborted();
        }
        return request<SystemAiCatalog>(connection, '/api/ai/usage', signal, language, fetcher);
      };
      const initial: { catalog?: SystemAiCatalog; summary?: UsagePage['summary']; orders?: OrderOverview } = {};
      const publish = () => {
        if (!showInitial || signal.aborted || (initial.catalog && initial.summary && initial.orders)) return;
        const modern = Array.isArray(initial.catalog?.entitlements);
        if (!modern && !initial.orders && !initial.summary) return;
        const sections = accountBillingSections({ ...initial, failures: [], stale: false }, zh);
        showInitial(sections.filter(section =>
          section.id === 'usage' ? !!initial.summary : section.id === 'orders' ? !!initial.orders : modern));
      };
      const [catalogResult, usageResult, orderResult] = await Promise.allSettled([
        readCatalog().then(catalog => { initial.catalog = catalog; publish(); return catalog; }),
        request<UsagePage>(connection, "/api/ai/summary", signal, language, fetcher)
          .then(page => { initial.summary = page.summary; publish(); return page; }),
        request<OrderOverview>(connection, "/api/ai/account-overview", signal, language, fetcher)
          .then(orders => { if (Array.isArray(orders.recent)) { initial.orders = orders; publish(); } return orders; }),
      ]);
      const currentOrders = orderResult.status === 'fulfilled' && Array.isArray(orderResult.value.recent)
        ? orderResult.value : undefined;
      const orders = currentOrders ?? previous?.orders;
      if (signal.aborted || (!currentOrders && catalogResult.status === 'rejected' && usageResult.status === 'rejected')) {
        throw new Error(copy.unavailable);
      }
      const catalog = catalogResult.status === "fulfilled" ? catalogResult.value : previous?.catalog;
      const summary = usageResult.status === "fulfilled" ? usageResult.value.summary : previous?.summary;
      const failures = [
        catalogResult.status === "rejected" && (catalog ? copy.balanceStale : copy.balanceUnavailable),
        usageResult.status === "rejected" && (summary ? copy.usageStale : copy.usageUnavailable),
      ].filter((message): message is string => !!message);
      if (Array.isArray(catalog?.entitlements) || orders) {
        cached = { key, catalog, summary, orders };
        return accountBillingSections({ catalog, summary, orders, stale: !currentOrders, failures }, zh);
      }
      // Older Servers only describe plans by group and lack the new model page.
      const [modelsResult] = await Promise.allSettled([readModelDisplay(base, requestOptions(connection, signal, language), fetcher)]);
      if (signal.aborted) throw new Error(copy.unavailable);
      const models: ModelCatalog | undefined = modelsResult.status === "fulfilled" ? {
        credentials: modelsResult.value.credentials.map(({ name, platform, models, defaultModelId }) => ({ name, platform, models, defaultModelId })),
        warnings: modelsResult.value.warnings.map(({ name, code }) => ({ name, code })),
      } : previous?.models;
      cached = { key, catalog, summary, models };
      const sections: AccountSection[] = [{
        id: "overview", title: copy.overview, actions: [actions.ai, actions.usage, actions.orders, actions.payments],
        message: failures.join(" ") || undefined, warning: failures.length > 0,
        metrics: [
          { label: copy.balance, value: catalog ? summaryMoney(catalog.balance) : copy.unavailable, detail: "USD" },
          { label: copy.requests, value: summary ? integer(summary.totalRequests) : copy.unavailable, detail: copy.last30Days },
          { label: copy.tokens, value: summary ? integer(summary.totalTokens) : copy.unavailable, detail: copy.last30Days },
          { label: copy.cost, value: summary ? summaryMoney(summary.totalActualCostUsd) : copy.unavailable, detail: copy.last30Days },
        ],
      }];
      if (catalog) {
        if (catalog.sources?.length) sections.push({
          id: 'sources', title: zh ? '预计扣费来源' : 'Expected billing source',
          rows: catalog.sources.map(source => ({ label: source.model, value: source.balance ? copy.balance : source.name ?? (zh ? '暂无可用额度' : 'No available quota') })),
        });
        for (const pack of catalog.packs ?? []) sections.push({
          id: `pack-${pack.id}`, title: pack.name, description: copy.remaining(money(pack.remainingUsd)),
          rows: [{ label: copy.expires, value: pack.expiresAt ? new Date(pack.expiresAt).toLocaleString(language) : copy.noExpiry }],
        });
        const subscriptions = catalog.groups.filter(group => group.subscriptionType === "subscription" && group.subscription);
        if (!subscriptions.length && !catalog.packs?.length) { sections.push({ id: "plans", title: copy.plans, message: copy.noPlans }); }
        for (const group of subscriptions) {
          const plan = group.subscription!;
          const quota = (label: string, value: number, max: number | null, remaining: number | null): NonNullable<AccountSection["meters"]>[number] => ({
            label, value, max,
            text: max === null ? `${money(value)} / ${copy.unlimited}` : `${money(value)} / ${money(max)}`,
            detail: max === null ? copy.noLimit : copy.remaining(money(remaining ?? Math.max(0, max - value))),
          });
          const date = plan.expiresAt ? new Date(plan.expiresAt) : undefined;
          sections.push({
            id: `plan-${group.groupId}`, title: group.name, description: `${copy.planUsage} · ${group.platform}`,
            message: group.status !== "active" ? copy.groupUnavailable : undefined, warning: group.status !== "active",
            rows: [
              { label: copy.status, value: plan.status === "active" ? copy.active : copy.inactive },
              { label: copy.expires, value: date && Number.isFinite(date.getTime()) ? date.toLocaleString(language) : copy.noExpiry },
              { label: copy.defaultModel, value: group.effectiveDefaultModelId || copy.notSet },
            ],
            meters: [
              quota(copy.daily, plan.dailyUsageUsd, plan.dailyLimitUsd, plan.dailyRemainingUsd),
              quota(copy.weekly, plan.weeklyUsageUsd, plan.weeklyLimitUsd, plan.weeklyRemainingUsd),
              quota(copy.monthly, plan.monthlyUsageUsd, plan.monthlyLimitUsd, plan.monthlyRemainingUsd),
            ],
          });
        }
        const balanceGroups = catalog.groups.filter(group => group.subscriptionType !== "subscription");
        if (balanceGroups.length) {
          sections.push({
            id: "balance-usage", title: copy.balanceUsage,
            table: {
              columns: [copy.group, copy.today, copy.last30Days, copy.total], filterLabel: copy.filterGroups, emptyMessage: copy.noGroups,
              rows: balanceGroups.map(group => [group.name, money(group.balanceUsage?.todayUsd ?? 0), money(group.balanceUsage?.last30DaysUsd ?? 0), money(group.balanceUsage?.totalUsd ?? 0)]),
            },
          });
        }
      }
      const rows = models?.credentials.flatMap(group => group.models.map(model => [model, group.name, group.platform, model === group.defaultModelId ? copy.default : ""])) ?? [];
      sections.push({
        id: "models", title: copy.models,
        message: modelsResult.status === "rejected" ? (models ? copy.modelsStale : copy.modelsUnavailable) : models?.warnings.length ? copy.modelWarnings(models.warnings.map(item => item.name).join(", ")) : undefined,
        warning: modelsResult.status === "rejected" || !!models?.warnings.length,
        table: { columns: [copy.model, copy.group, copy.platform, copy.preference], rows, filterLabel: copy.filterModels, emptyMessage: models ? copy.noModels : copy.modelsUnavailable },
      });
      return sections;
    },
    async onAction(action, connection) {
      const paths: Record<string, string> = { ai: "/settings/ai", balance: "/settings/ai#ai-balance", owned: "/settings/ai#ai-owned", usage: "/settings/usage", orders: "/settings/orders", payments: "/settings/payments" };
      if (Object.hasOwn(paths, action) && !await vscode.env.openExternal(vscode.Uri.parse(`${serverUrl(connection.serverUrl)}${paths[action]}`))) {
        throw new Error('Unable to open the account page.');
      }
    },
  };
}

function serverUrl(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) { throw new Error("Invalid Server address."); }
  return url.toString().replace(/\/+$/u, "");
}

function requestOptions(connection: AccountSectionConnection, signal: AbortSignal, language: string): RequestInit {
  return {
    method: "GET", redirect: "error", credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { Accept: "application/json", "Accept-Language": language, Authorization: `Bearer ${connection.accessToken}` },
  };
}

async function request<T>(connection: AccountSectionConnection, path: string, signal: AbortSignal, language: string, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(`${serverUrl(connection.serverUrl)}${path}`, requestOptions(connection, signal, language));
  // Error bodies and credential catalogue fields are never forwarded to the webview.
  if (!response.ok) { throw new Error(`Account request failed (${response.status}).`); }
  const payload = await response.json() as { errCode: number; data?: T };
  if (payload.errCode !== 0 || !payload.data || typeof payload.data !== "object") { throw new Error("Invalid account response."); }
  return payload.data;
}

function aiCopy(zh: boolean) {
  return zh ? {
    title: "系统 AI", overview: "用量概览", manageAi: "管理模型", usageDetails: "用量明细", orders: "我的订单",
    balance: "可用余额", requests: "请求数", tokens: "Token 数", cost: "实际费用", last30Days: "近 30 天",
    unavailable: "暂不可用", balanceUnavailable: "余额与套餐信息暂不可用。", usageUnavailable: "用量统计暂不可用。",
    balanceStale: "余额与套餐刷新失败，保留上次数据。", usageStale: "用量统计刷新失败，保留上次数据。", modelsStale: "模型目录刷新失败，保留上次数据。",
    plans: "套餐用量", planUsage: "订阅套餐", noPlans: "暂无生效中的套餐。", status: "状态", active: "生效中", inactive: "未生效",
    expires: "到期时间", noExpiry: "未设置到期时间", defaultModel: "默认模型", notSet: "未设置",
    daily: "每日额度", weekly: "每周额度", monthly: "每月额度", unlimited: "不限额", noLimit: "未设置额度上限",
    remaining: (value: string) => `剩余 ${value}`, groupUnavailable: "该服务组当前已停用。",
    balanceUsage: "余额计费用量", group: "服务组", today: "今日", total: "累计", filterGroups: "筛选服务组", noGroups: "暂无余额计费服务组。",
    models: "可用模型", model: "模型", platform: "平台", preference: "偏好", default: "默认",
    filterModels: "筛选模型、服务组或平台", noModels: "暂无可用模型。", modelsUnavailable: "模型目录暂不可用。",
    modelWarnings: (names: string) => `部分服务组的模型目录暂不可用：${names}`,
  } : {
    title: "System AI", overview: "Usage overview", manageAi: "Manage models", usageDetails: "Usage details", orders: "My orders",
    balance: "Available balance", requests: "Requests", tokens: "Tokens", cost: "Actual cost", last30Days: "Last 30 days",
    unavailable: "Unavailable", balanceUnavailable: "Balance and plans are unavailable.", usageUnavailable: "Usage statistics are unavailable.",
    balanceStale: "Balance and plan refresh failed. Showing previous data.", usageStale: "Usage refresh failed. Showing previous data.", modelsStale: "Model catalogue refresh failed. Showing previous data.",
    plans: "Plan usage", planUsage: "Subscription plan", noPlans: "No active plans.", status: "Status", active: "Active", inactive: "Inactive",
    expires: "Expires", noExpiry: "No expiry set", defaultModel: "Default model", notSet: "Not set",
    daily: "Daily quota", weekly: "Weekly quota", monthly: "Monthly quota", unlimited: "Unlimited", noLimit: "No quota limit",
    remaining: (value: string) => `${value} remaining`, groupUnavailable: "This service group is currently disabled.",
    balanceUsage: "Balance billing usage", group: "Service group", today: "Today", total: "Total", filterGroups: "Filter service groups", noGroups: "No balance billing groups.",
    models: "Available models", model: "Model", platform: "Platform", preference: "Preference", default: "Default",
    filterModels: "Filter models, service groups or platforms", noModels: "No available models.", modelsUnavailable: "The model catalogue is unavailable.",
    modelWarnings: (names: string) => `Model catalogues are unavailable for some service groups: ${names}`,
  };
}
