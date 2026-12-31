import { t } from './localization';
import type { ModelBillingChange } from './model-billing-types';

export interface User {
  userId: string;
  email: string | null;
  displayName: string;
  avatarUrl?: string;
}

export interface Connection {
  serverUrl: string;
  accessToken: string;
}
export interface LoginSession extends Connection {
  user: User;
  apiKeyId: string;
  expiresAt?: string;
  sessionCookie?: string;
}

export interface WelcomeBanner {
  scope: string;
  revision: number;
  title: string;
  description: string;
  action: string;
  busy: boolean;
}

export interface AccountState {
  status: 'signed-out' | 'checking' | 'authenticated' | 'expired' | 'error';
  serverUrl: string;
  aiConfigured?: boolean;
  user?: User;
  expiresAt?: string;
  error?: string;
  revision: number;
}

interface ApiEnvelope<T> { errCode: number; errMessage?: string; data?: T }
interface MeResponse {
  profile: User | null;
  principal?: { apiKeyId?: string; expiresAt?: string };
}

export interface SystemAiUsage {
  balance: number;
  groups: { groupId: number; name: string; subscriptionType: string; subscription?: {
    status: string; dailyLimitUsd: number | null; dailyUsageUsd: number;
    weeklyLimitUsd: number | null; weeklyUsageUsd: number;
    monthlyLimitUsd: number | null; monthlyUsageUsd: number;
  } }[];
}

export class AuthError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

class ConnectionError extends AuthError {}

export function serverConnectionError(serverUrl: string, error: unknown): AuthError {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new ConnectionError(t('The account server took too long to respond. Try again.'));
  }
  const server = new URL(serverUrl);
  return new ConnectionError(server.hostname === '127.0.0.1'
    ? t('Cannot connect to SteamHarness Server at {0}. Check that the local service is running, then try again.', server.host)
    : t('Cannot connect to SteamHarness Server. Check the server address and network.'));
}

export function normalizeProjectServerUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new AuthError(t("Enter a valid server address.")); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new AuthError(t("The server address must use HTTP or HTTPS and contain no credentials or query parameters."));
  }
  // `localhost` and `127.0.0.1` are the same dev server. Stored sessions match
  // on the normalized URL, so the two spellings must not invalidate each other
  // across restarts.
  if (url.hostname === 'localhost' || url.hostname === '::1' || url.hostname === '[::1]') {
    url.hostname = '127.0.0.1';
  }
  return url.toString().replace(/\/+$/, '');
}

/**
 * Remove deployment and credential material before an untrusted project
 * worker inherits the Studio process environment. Project workers receive
 * their scoped Workflow connection through the host protocol instead.
 */
export function isPrivateEnvironmentKey(key: string): boolean {
  return /^(?:NODE_OPTIONS|NODE_PATH|STUDIO_STEAMHARNESS_SOURCE|TSX_TSCONFIG_PATH|STEAMHARNESS_(?:SERVICE_CHANNEL|PROJECT_PACKAGE_DIR|LOCAL_(?:HARNESS_ROOT|SHARED_ROOT|SOURCE_MODE)|STUDIO_(?:NODE_RUNTIME|PROJECT_MODULES|ORIGINAL_PATH|BUILD_ROOT|PROFILE)|IM_SIGNING_KEY_B64))$/iu.test(key) ||
    /^STEAMHARNESS_(?:STUDIO_(?:WEB_|DEV_|MANIFEST_|PACKAGED|TRUSTED_DOMAINS)|STORE_(?:DEV_|VERIFY_KEY|SIGNING_))/iu.test(key) ||
    /^(?:STEAMHARNESS_(?:AI|LLM|SERVER|PUBLIC_SERVER|FILE_SERVER|STUDIO_INTERNAL)(?:_|$)|SUB2API_)/iu.test(key) ||
    /(?:^|_)(?:API[_-]?KEY|ACCESS[_-]?KEY(?:_ID)?|SECRET|TOKEN|PASSWORD|PRIVATE[_-]?KEY|DATABASE_URL|REDIS_URL|CREDENTIALS?|AUTH(?:ORIZATION)?|CONFIG)(?:$|_)/iu.test(key) ||
    /^(?:DOCKER_CONFIG|KUBECONFIG|SSH_AUTH_SOCK|GIT_(?:CONFIG|SSH|ASKPASS|SSH_COMMAND)|NPM_CONFIG_USERCONFIG|PIP_CONFIG_FILE|CARGO_HOME|AZURE_CONFIG_DIR)$/iu.test(key);
}

export function sanitizeProjectEnvironment(base: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(base).filter(([key, value]) => value !== undefined && !isPrivateEnvironmentKey(key)));
}

export class ServerClient {
  readonly serverUrl: string;
  constructor(serverUrl: string, private readonly fetcher: typeof fetch = fetch) {
    this.serverUrl = normalizeProjectServerUrl(serverUrl);
  }

  private async request<T>(path: string, options: {
    accessToken?: string; sessionCookie?: string; body?: object; method?: string; signal?: AbortSignal;
    headersReceived?: (headers: Headers) => void;
  } = {}): Promise<T> {
    const { accessToken, sessionCookie, body, method = body ? 'POST' : 'GET' } = options;
    let response: Response;
    try {
      response = await this.fetcher(`${this.serverUrl}${path}`, {
        method, redirect: 'error', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        credentials: 'omit',
        headers: {
          Accept: 'application/json', 'Accept-Language': 'zh-CN',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...(sessionCookie ? { Cookie: sessionCookie } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) { throw serverConnectionError(this.serverUrl, error); }
    options.headersReceived?.(response.headers);
    let payload: ApiEnvelope<T>;
    try { payload = await response.json() as ApiEnvelope<T>; }
    catch (error) {
      if (response.ok && !(error instanceof SyntaxError)) throw serverConnectionError(this.serverUrl, error);
      throw new AuthError(t("The server returned an invalid response."), response.status);
    }
    if (!response.ok || payload.errCode !== 0 || payload.data === undefined) {
      const message = response.status === 401
        ? (path === '/api/auth/login' ? t("Incorrect email or password.") : t("Sign-in expired. Sign in again."))
        : response.status === 429 ? t("Too many requests. Try again later.")
          : payload.errMessage || t("SteamHarness Server request failed ({0}).", response.status);
      throw new AuthError(accessToken ? message.replaceAll(accessToken, '[redacted]') : message, response.status);
    }
    return payload.data;
  }

  async verify(connection: Connection, signal?: AbortSignal): Promise<LoginSession> {
    if (normalizeProjectServerUrl(connection.serverUrl) !== this.serverUrl || !connection.accessToken) {
      throw new AuthError(t("Sign-in credentials do not match the server."), 401);
    }
    const me = await this.request<MeResponse>('/api/auth/me', { accessToken: connection.accessToken, signal });
    const profile = me.profile;
    if (!profile || typeof profile.userId !== 'string' || !profile.userId || (profile.email !== null && typeof profile.email !== 'string') || typeof profile.displayName !== 'string' || !me.principal?.apiKeyId) {
      throw new AuthError(t("The server did not return valid account information."));
    }
    let avatarUrl: string | undefined;
    if (typeof profile.avatarUrl === 'string' && profile.avatarUrl) {
      try {
        const url = new URL(profile.avatarUrl, `${this.serverUrl}/`);
        const imageData = /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(url.href) && url.href.length <= 1024 * 1024;
        if ((['http:', 'https:'].includes(url.protocol) || imageData) && !url.username && !url.password) { avatarUrl = url.toString(); }
      } catch { /* An invalid avatar does not invalidate the account. */ }
    }
    return {
      serverUrl: this.serverUrl, accessToken: connection.accessToken,
      user: { userId: profile.userId, email: profile.email, displayName: profile.displayName, avatarUrl },
      apiKeyId: me.principal.apiKeyId, expiresAt: me.principal.expiresAt,
    };
  }

  async browserSession(connection: Connection, returnTo: string): Promise<string> {
    if (normalizeProjectServerUrl(connection.serverUrl) !== this.serverUrl || !connection.accessToken) {
      throw new AuthError(t("Sign-in credentials do not match the server."), 401);
    }
    const result = await this.request<{ code: string }>('/api/auth/browser-session', {
      accessToken: connection.accessToken, body: { returnTo },
    });
    if (typeof result.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.code)) {
      throw new AuthError(t("The server returned an invalid response."));
    }
    return `${this.serverUrl}/api/auth/browser-session?code=${encodeURIComponent(result.code)}`;
  }

  systemAiUsage(connection: Connection): Promise<SystemAiUsage> {
    if (normalizeProjectServerUrl(connection.serverUrl) !== this.serverUrl) throw new AuthError(t('System AI is unavailable.'));
    return this.request('/api/ai/usage', { accessToken: connection.accessToken });
  }

  readModelBilling(connection: Connection, signal: AbortSignal, legacy = false): Promise<unknown> {
    return this.request(legacy ? '/api/ai/usage' : '/api/ai/preferences', { accessToken: connection.accessToken, signal });
  }

  saveModelBilling(connection: Connection, change: ModelBillingChange, signal: AbortSignal): Promise<unknown> {
    return this.request('/api/ai/preferences', { accessToken: connection.accessToken, method: 'PATCH', body: change, signal });
  }

  async resource(connection: Connection, kind: string, target: Record<string, string>): Promise<unknown> {
    if (normalizeProjectServerUrl(connection.serverUrl) !== this.serverUrl || !target.projectId) { throw new AuthError('Invalid resource server or project.'); }
    const prefix = `/api/projects/${encodeURIComponent(target.projectId)}`;
    const auth = { accessToken: connection.accessToken };
    if (kind === 'file') {
      const result = await this.request<{ files: { path: string; content: string; encoding?: string }[] }>(`${prefix}/files?target=${encodeURIComponent(target.target || 'latest')}&includeBinary=true`, auth);
      const file = result.files.find((file) => file.path === target.filePath);
      if (!file) { throw new AuthError(t("File does not exist.")); }
      return file;
    }
    if (kind === 'project' || kind === 'kanban') { return this.request(`${prefix}/structure`, auth); }
    throw new AuthError('Unsupported resource type.');
  }

  async revoke(session: LoginSession): Promise<void> {
    // Legacy password logins could carry two independently valid credentials.
    await Promise.all([this.request('/api/auth/logout', {accessToken:session.accessToken,method:'POST'}),
      ...(session.sessionCookie ? [this.request('/api/auth/logout',{sessionCookie:session.sessionCookie,method:'POST'})] : [])]);
  }
}

interface SecretStore {
  get(): PromiseLike<string | undefined>;
  store(value: string): PromiseLike<void>;
  delete(): PromiseLike<void>;
}

// Browser timers are numeric. A reconnect must not keep a Node host running.
function unrefTimer(timer: unknown): void {
  if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
}

export class Account {
  private session?: LoginSession;
  private verified = false;
  private stored?: string;
  private initialized = false;
  private epoch = 0;
  private writes = Promise.resolve();
  private verification?: { epoch: number; promise: Promise<void> };
  private reconnect?: ReturnType<typeof setTimeout>;
  private state: AccountState;

  constructor(
    serverUrl: string, private readonly secrets: SecretStore,
    private readonly onChange: (state: AccountState) => void,
    private readonly client = (url: string) => new ServerClient(url),
  ) {
    this.state = { status: 'signed-out', serverUrl: normalizeProjectServerUrl(serverUrl), revision: 0 };
  }

  getState(): AccountState { return { ...this.state, user: this.state.user && { ...this.state.user } }; }
  getSession(): LoginSession | undefined {
    const session = this.verified ? this.session : undefined;
    return session?.expiresAt !== undefined && !(Date.parse(session.expiresAt) > Date.now()) ? undefined : session;
  }
  /** Selects local files only. Network callers use getSession()/getConnection(). */
  getLocalWorkspaceIdentity(): { serverUrl: string; user: { userId: string } } | undefined {
    const session = this.session;
    if (!session || typeof session.user?.userId !== 'string' || !session.user.userId.trim()) return;
    if (session.expiresAt !== undefined && !(Date.parse(session.expiresAt) > Date.now())) return;
    return { serverUrl: this.state.serverUrl, user: { userId: session.user.userId } };
  }
  getConnection(): Connection | undefined {
    const session = this.getSession();
    return session ? { serverUrl: session.serverUrl, accessToken: session.accessToken } : undefined;
  }

  private update(status: AccountState['status'], error?: string): void {
    this.state = { status, serverUrl: this.state.serverUrl, user: this.session?.user, expiresAt: this.session?.expiresAt, error, revision: this.state.revision + 1 };
    this.onChange(this.getState());
  }

  private async save(session: LoginSession | undefined, epoch: number): Promise<void> {
    this.writes = this.writes.catch(() => undefined).then(async () => {
      if (epoch !== this.epoch) { return; }
      const encoded = session ? JSON.stringify(session) : undefined;
      const previous = this.stored;
      if (this.initialized && encoded === previous) { return; }
      this.initialized = true;
      this.stored = encoded;
      try {
        if (encoded) { await this.secrets.store(encoded); }
        else { await this.secrets.delete(); }
      } catch (error) { this.stored = previous; throw error; }
    });
    await this.writes;
  }

  async restore(onLocalRead?: () => void): Promise<void> {
    let verification: Promise<void> | undefined;
    try {
      const epoch = await this.readStoredSession();
      if (epoch !== undefined && epoch === this.epoch) verification = this.verifySession(false);
    } finally { onLocalRead?.(); }
    await verification;
  }

  private async readStoredSession(): Promise<number | undefined> {
    const readingEpoch = this.epoch;
    let encoded: string | undefined;
    for (;;) {
      const pendingWrites = this.writes;
      await pendingWrites.catch(() => undefined);
      encoded = await this.secrets.get();
      if (readingEpoch !== this.epoch) { return; }
      // A login can queue its save while a background read is still in flight.
      if (pendingWrites === this.writes) { break; }
    }
    if (this.initialized && encoded === this.stored) {
      // A transient verification failure must not strand a cached session.
      return this.session && this.state.status === 'error' ? this.epoch : undefined;
    }
    this.initialized = true;
    this.stored = encoded;
    const epoch = this.beginChange();
    const previous = this.getSession();
    this.session = undefined;
    this.verified = false;
    if (!encoded) { this.update('signed-out'); return; }
    try {
      const saved = JSON.parse(encoded) as LoginSession;
      if (normalizeProjectServerUrl(saved.serverUrl) !== this.state.serverUrl) {
        // Treat another server's session as absent, including on local sign-out.
        this.stored = undefined;
        this.update('signed-out'); return;
      }
      if (typeof saved.accessToken !== 'string' || !saved.accessToken) {
        await this.save(undefined, epoch); this.update('signed-out'); return;
      }
      if (saved.expiresAt !== undefined && !(typeof saved.expiresAt === 'string' && Date.parse(saved.expiresAt) > Date.now())) {
        await this.save(undefined, epoch); this.update('expired', t("Sign-in expired. Sign in again.")); return;
      }
      this.session = saved;
      this.verified = previous?.serverUrl === saved.serverUrl && previous.accessToken === saved.accessToken;
      // Shared-secret notifications must not start a write/restore loop across windows.
      return epoch;
    } catch {
      if (epoch !== this.epoch) { return; }
      this.session = undefined;
      this.verified = false;
      await this.save(undefined, epoch);
      this.update('signed-out');
    }
  }

  async login(serverUrl: string, authorize: () => Promise<LoginSession>, signal?: AbortSignal): Promise<void> {
    const url = normalizeProjectServerUrl(serverUrl);
    const epoch = this.beginChange();
    this.update('checking');
    try {
      const session = await authorize();
      if (epoch !== this.epoch || signal?.aborted) { await this.client(url).revoke(session).catch(() => undefined); signal?.throwIfAborted(); return; }
      try { await this.save(session, epoch); }
      catch (error) { await this.client(url).revoke(session).catch(() => undefined); throw error; }
      if (epoch !== this.epoch || signal?.aborted) {
        await this.client(url).revoke(session).catch(() => undefined);
        if (epoch === this.epoch) await this.save(undefined, epoch);
        signal?.throwIfAborted(); return;
      }
      const previous = this.session;
      this.session = session;
      this.verified = true;
      this.state.serverUrl = url;
      this.update('authenticated');
      if (previous && previous.accessToken !== session.accessToken) { await this.client(previous.serverUrl).revoke(previous).catch(() => undefined); }
    } catch (error) {
      if (epoch === this.epoch) { this.update('error', error instanceof Error ? error.message : t("Sign-in failed.")); }
      throw error;
    }
  }

  async verify(): Promise<void> {
    await this.verifySession(true);
  }

  async refresh(): Promise<void> {
    if (this.verified && this.state.status !== 'checking') { await this.verifySession(true, true); }
  }

  private beginChange(): number {
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    return ++this.epoch;
  }

  dispose(): void { this.beginChange(); }

  private async verifySession(persist: boolean, background = false, deadline = Date.now() + 120_000, delay = 1_000): Promise<void> {
    if (this.verification?.epoch === this.epoch) { return this.verification.promise; }
    const session = this.session;
    if (!session) { this.update('signed-out'); return; }
    const epoch = this.beginChange();
    if (session.expiresAt !== undefined) deadline = Math.min(deadline, Date.parse(session.expiresAt));
    if (!background) { this.update('checking'); }
    const promise = (async () => {
      try {
        const verified = { ...await this.client(session.serverUrl).verify(session), sessionCookie: session.sessionCookie };
        if (epoch !== this.epoch) { return; }
        if (persist) { await this.save(verified, epoch); }
        if (epoch !== this.epoch) { return; }
        const changed = JSON.stringify(verified) !== JSON.stringify(session);
        this.session = verified;
        this.verified = true;
        if (!background || changed || this.state.status !== 'authenticated') { this.update('authenticated'); }
      } catch (error) {
        if (epoch !== this.epoch) { return; }
        if (error instanceof AuthError && error.status === 401) {
          this.session = undefined;
          this.verified = false;
          await this.save(undefined, epoch);
          if (epoch === this.epoch) { this.update('expired', error.message); }
        } else {
          const transient = error instanceof ConnectionError ||
            (error instanceof AuthError && [408,500,502,503,504].includes(error.status ?? 0));
          // Retry only the read-only session check. A saved login on a cold
          // start is still unusable until the server has verified it.
          if (transient && Date.now() + delay < deadline) {
            this.reconnect = setTimeout(() => {
              if (epoch === this.epoch && Date.now() < deadline) {
                void this.verifySession(persist, true, deadline, Math.min(delay * 2, 20_000)).catch(() => undefined);
              }
            }, delay);
            unrefTimer(this.reconnect);
          }
          if (!background) {
            if (transient && this.getSession()) this.update('authenticated');
            else this.update('error', error instanceof Error ? error.message : t("Account verification failed."));
          }
        }
      }
    })();
    this.verification = { epoch, promise };
    try { await promise; }
    finally { if (this.verification?.epoch === epoch) { this.verification = undefined; } }
  }

  async invalidate(connection: Connection): Promise<void> {
    if (this.session?.accessToken !== connection.accessToken || this.session.serverUrl !== connection.serverUrl) { return; }
    const epoch = this.beginChange();
    this.session = undefined;
    this.verified = false;
    await this.save(undefined, epoch);
    if (epoch === this.epoch) { this.update('expired', t("Sign-in expired. Sign in again.")); }
  }

  async logout(revoke = true): Promise<void> {
    const session = this.session;
    const epoch = this.beginChange();
    this.session = undefined;
    this.verified = false;
    await this.save(undefined, epoch);
    if (epoch === this.epoch) { this.update('signed-out'); }
    if (session && revoke) {
      try { await this.client(session.serverUrl).revoke(session); }
      catch { /* Local sign-out must still work when the server is unavailable. */ }
    }
  }

  async changeServer(serverUrl: string): Promise<void> {
    const url = normalizeProjectServerUrl(serverUrl);
    if (url === this.state.serverUrl) { return; }
    await this.logout(false);
    this.state.serverUrl = url;
    this.update('signed-out');
  }
}

export function projectAuthEnvironment(
  base: Record<string, string | undefined>, connection: Connection | undefined, authDirectory: string,
): Record<string, string | undefined> {
  const cleanBase = sanitizeProjectEnvironment(base);
  delete cleanBase.STEAMHARNESS_LLM_SERVER_URL;
  delete cleanBase.STEAMHARNESS_LLM_SERVER_TOKEN;
  return {
    ...cleanBase, STEAMHARNESS_CLI_AUTH_DIR: authDirectory,
    STEAMHARNESS_SERVER_URL: connection?.serverUrl ?? '', STEAMHARNESS_SERVER_ADMIN_KEY: connection?.accessToken ?? '', STEAMHARNESS_SERVER_TOKEN: '',
    STEAMHARNESS_AI_SERVER_URL: '', STEAMHARNESS_AI_API_KEY: '',
  };
}
