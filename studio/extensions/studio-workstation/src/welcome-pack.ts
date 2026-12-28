import * as vscode from 'vscode';
import { locale, t } from './localization';
import { accountRequest, responseData } from './service-request.mts';
import type { Connection, WelcomeBanner } from './workflow-auth-client';

interface Offer {
  revision: number;
  model: string;
  modelName: string;
  quotaUsd: number;
  days: number;
  claimBy: string;
  prompted: boolean;
}

interface Host {
  getConnection(): Connection | undefined;
  getAccountScopeKey(): string | undefined;
  refresh(model: string): Promise<boolean>;
  publish(): void;
}

function validOffer(offer: Offer | null): offer is Offer {
  return !!offer && Number.isSafeInteger(offer.revision) && offer.revision > 0
    && Number.isFinite(offer.quotaUsd) && offer.quotaUsd > 0 && Number.isInteger(offer.days) && offer.days > 0
    && typeof offer.model === 'string' && !!offer.model && typeof offer.modelName === 'string'
    && offer.modelName.length > 0 && offer.modelName.length <= 100 && typeof offer.prompted === 'boolean'
    && typeof offer.claimBy === 'string' && Date.parse(offer.claimBy) > Date.now();
}

const path = '/api/ai/welcome-pack';
function post(revision: number, signal: AbortSignal): RequestInit {
  return {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  };
}

/** One signed-in host owns the offer for every entry point. Only display fields cross into the UI. */
export class WelcomePack implements vscode.Disposable {
  private scope?: string;
  private binding?: Connection;
  private lifetime = new AbortController();
  private offer?: Offer;
  private reading?: Promise<void>;
  private readRevision = 0;
  private checked = 0;
  private busy = false;
  private prompting = false;
  private disposed = false;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(private readonly host: Host) {}

  private current() {
    const active = this.host.getConnection();
    return !this.lifetime.signal.aborted && !!active && this.scope === this.host.getAccountScopeKey()
      && active.accessToken === this.binding?.accessToken && active.serverUrl === this.binding.serverUrl;
  }

  banner(): WelcomeBanner | undefined {
    const offer = this.offer;
    if (!this.scope || !offer || !this.current()) return;
    const amount = '$' + offer.quotaUsd;
    const deadline = new Date(offer.claimBy).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
    return {
      scope: this.scope, revision: offer.revision, busy: this.busy,
      title: t('Welcome pack · {0} for {1}', amount, offer.modelName),
      description: t('Claim by {0}. Valid for {1} days after claiming. Start chatting without an API key.', deadline, offer.days),
      action: this.busy ? t('Claiming…') : t('Claim for free'),
    };
  }

  private update(offer?: Offer) {
    clearTimeout(this.expiry);
    this.offer = offer;
    if (offer) this.expiry = setTimeout(() => this.update(), Math.min(2_147_483_647, Date.parse(offer.claimBy) - Date.now()));
    this.host.publish();
  }

  async sync(force = false) {
    if (this.disposed) return;
    const scope = this.host.getAccountScopeKey();
    const binding = this.host.getConnection();
    if (this.scope !== scope || binding?.accessToken !== this.binding?.accessToken || binding?.serverUrl !== this.binding?.serverUrl) {
      this.lifetime.abort();
      this.lifetime = new AbortController();
      this.scope = scope;
      this.binding = binding;
      this.reading = undefined;
      this.prompting = this.busy = false;
      this.checked = 0;
      if (this.offer) this.update();
    }
    if (!scope || !binding || this.busy || this.lifetime.signal.aborted) return;
    if (this.reading) return this.reading;
    if (!force && Date.now() - this.checked < 30_000) return;
    this.checked = Date.now();
    const signal = this.lifetime.signal;
    const readRevision = ++this.readRevision;
    const request = async () => {
      try {
        const auth = accountRequest(this.host, binding);
        const response = await auth.fetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
        const { offer } = await responseData<{ offer: Offer | null }>(response);
        auth.check();
        if (signal.aborted || readRevision !== this.readRevision || this.busy || !this.current()) return;
        const next = validOffer(offer) ? offer : undefined;
        const previous = this.offer;
        if (JSON.stringify(next) !== JSON.stringify(this.offer)) this.update(next);
        if (previous && !next) void this.host.refresh(previous.model).catch(() => false);
      } catch {
        // Offline and older Servers must never block a conversation.
        if (!signal.aborted) this.checked = 0;
      }
    };
    this.reading = request().finally(() => { if (readRevision === this.readRevision) this.reading = undefined; });
    return this.reading;
  }

  async prompt(visible: () => boolean) {
    if (!visible()) return;
    await this.sync();
    const offer = this.offer, banner = this.banner();
    if (!offer || offer.prompted || !banner || this.busy || this.prompting || !visible()) return;
    const signal = this.lifetime.signal;
    this.prompting = true;
    try {
      const auth = accountRequest(this.host);
      const response = await auth.fetch(path + '/prompt', post(offer.revision, signal));
      const { show } = await responseData<{ show: boolean }>(response);
      auth.check();
      if (signal.aborted || !this.current() || this.offer !== offer || this.busy) return;
      if (show !== true) {
        await this.sync(true);
        return;
      }
      offer.prompted = true;
      if (!visible()) return;
      const accept: vscode.MessageItem = { title: banner.action };
      const answer = await vscode.window.showInformationMessage(banner.title, {
        modal: true, detail: banner.description + '\n\n' + t('You can also claim this pack in Settings → Models or Account.'),
      }, accept, { title: t('Not now'), isCloseAffordance: true });
      if (answer === accept && !signal.aborted && visible()) await this.claim(banner.scope, banner.revision);
    } catch {
      // A failed prompt has no effect on the manual claim actions.
    } finally {
      if (!signal.aborted) this.prompting = false;
    }
  }

  async claim(scope: string, revision: number) {
    const offer = this.offer;
    if (!scope || scope !== this.scope || !this.current() || this.busy || !offer || offer.revision !== revision) return false;
    const signal = this.lifetime.signal;
    ++this.readRevision;
    this.reading = undefined;
    this.busy = true;
    this.host.publish();
    try {
      const auth = accountRequest(this.host);
      const response = await auth.fetch(path + '/claim', post(revision, signal));
      const result = await responseData<{ claimed: boolean; model: string }>(response);
      auth.check();
      if (signal.aborted || !this.current()) return false;
      if (result.claimed !== true || result.model !== offer.model) throw new Error();
      this.update();
      this.checked = Date.now();
      const ready = await this.host.refresh(offer.model).catch(() => false);
      if (signal.aborted || !this.current()) return false;
      void vscode.window.showInformationMessage(ready
        ? t('{0} is ready. Open a Bot and send your first message.', offer.modelName)
        : t('Pack claimed. Refresh Models in Settings to see {0}.', offer.modelName));
      return true;
    } catch {
      if (signal.aborted || !this.current()) return false;
      this.busy = false;
      await this.sync(true);
      if (!signal.aborted && this.current()) {
        void vscode.window.showWarningMessage(this.offer
          ? t('Could not confirm the claim. Try again in Settings → Models or Account.')
          : t('This offer is no longer available. Check your packs in Settings → Account.'));
      }
      return false;
    } finally {
      if (!signal.aborted) {
        this.busy = false;
        this.host.publish();
      }
    }
  }

  dispose() {
    this.disposed = true;
    this.lifetime.abort();
    clearTimeout(this.expiry);
  }
}
