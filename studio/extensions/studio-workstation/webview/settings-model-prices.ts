import { Bot, Brain, CalendarRange, Code, Coins, Cpu, Gem, Rocket, Sparkles, Zap, createElement, type IconNode } from 'lucide';
import { longContextTokenRates, type AgentModelTokenRates } from '../../../../shared/project-configuration/model-attributes';
import type { ListedModel } from '../src/user-model-catalog-types';
import type { UserModelPlanOffer } from '../src/user-model-plan-types';
import { locale, t } from './localization';
import './settings-model-prices.css';

function item<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  element.className = className;
  return element;
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 15 });
function metric(list: HTMLElement, label: string, value: string, muted = false): void {
  if (value.startsWith('$') && value.length > 7) list.classList.add('wide-values');
  const pair = item('div', undefined, muted ? 'no-cap' : '');
  pair.append(item('dt', label), item('dd', value));
  list.append(pair);
}

function rateList(price: AgentModelTokenRates): HTMLElement {
  const list = item('dl', undefined, 'settings-model-rates');
  metric(list, t('Input'), dollars.format(price.input));
  metric(list, t('Output'), dollars.format(price.output));
  metric(list, t('Cache read'), dollars.format(price.cacheRead));
  metric(list, t('Cache write'), dollars.format(price.cacheWrite));
  return list;
}

export function modelPriceLine(model: ListedModel): HTMLElement {
  return model.price ? rateList(model.price) : item('p', t('Pricing unavailable'), 'settings-model-no-prices muted');
}

export function modelLongContextPrices(model: ListedModel): HTMLElement | undefined {
  const price = model.price;
  if (!price?.longContext) return;
  const longRates = longContextTokenRates(price);
  if (!longRates) return;
  const threshold = price.longContext.threshold.toLocaleString(locale());
  const tiers = item('div', undefined, 'settings-model-price-tiers');
  tiers.append(
    item('p', t('Standard · ≤ {0} input tokens including cache', threshold)),
    rateList(price),
    item('p', t('Long context · > {0} input tokens including cache', threshold)),
    rateList(longRates),
  );
  return tiers;
}

const planIcons: Record<string, IconNode> = {
  sparkles: Sparkles, bot: Bot, brain: Brain, cpu: Cpu, zap: Zap, code: Code, rocket: Rocket, gem: Gem,
};

function planIcon(offer: UserModelPlanOffer): HTMLElement {
  const fallback = offer.kind === 'pack' ? Coins : CalendarRange;
  const tile = item('span', undefined, 'settings-plan-icon');
  tile.setAttribute('aria-hidden', 'true');
  if (offer.icon && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(offer.icon)) {
    const image = item('img');
    image.alt = '';
    image.addEventListener('error', () => tile.replaceChildren(createElement(fallback)), { once: true });
    image.src = offer.icon;
    tile.append(image);
  } else {
    const preset = offer.icon && Object.hasOwn(planIcons, offer.icon) ? planIcons[offer.icon] : undefined;
    tile.append(createElement(preset ?? fallback));
  }
  return tile;
}

export function renderPlanOffer(offer: UserModelPlanOffer, link: HTMLAnchorElement): HTMLLIElement {
  const card = item('li');
  if (offer.kind) card.dataset.kind = offer.kind;
  const title = item('div', undefined, 'settings-model-plan-title');
  const copy = item('div', undefined, 'settings-plan-copy');
  copy.append(link);
  if (offer.kind) copy.append(item('span', offer.kind === 'pack' ? t('Credit pack') : t('Monthly plan · {0} days', offer.days ?? 30), 'muted'));
  title.append(planIcon(offer), copy, item('strong', offer.price, 'settings-plan-price'));
  card.append(title);
  if (offer.kind) {
    const facts = item('dl', undefined, 'settings-plan-limits');
    const allowance = (value: number | undefined) => value === undefined ? t('No extra cap') : dollars.format(value);
    if (offer.kind === 'subscription') {
      metric(facts, t('Daily'), allowance(offer.daily), offer.daily === undefined);
      metric(facts, t('Weekly'), allowance(offer.weekly), offer.weekly === undefined);
      metric(facts, t('Monthly'), allowance(offer.monthly), offer.monthly === undefined);
    } else {
      metric(facts, t('Total credit'), offer.quotaUsd != null ? dollars.format(offer.quotaUsd) : t('Not provided'));
      const duration = offer.days === 1 ? t('1 day') : offer.days ? t('{0} days', new Intl.NumberFormat(locale()).format(offer.days)) : t('No expiry');
      metric(facts, t('Validity'), duration);
    }
    card.append(facts);
  }
  if (offer.description) card.append(item('p', offer.description, 'muted'));
  return card;
}
