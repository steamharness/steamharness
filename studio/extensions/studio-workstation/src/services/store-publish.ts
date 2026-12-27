import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { storeProjectConsolePath, publicationUrl, storeProfileDescriptionLimit, storeProfileTitleLimit, storeProjectEditorPath } from '../../../../../shared/service-urls/store-publication.ts';

import { selectedStoreServer, storeUrl } from './store.ts';
import { t } from '../localization.ts';
import { storeDeveloperName } from '../store-developer.mts';
import { readStoreArchive } from './store-install.ts';
import { accountRequest, responseData, StudioHttpError } from './studio-platform.ts';
import type { InternalLayerHost, ProjectConnection, StudioProjectDeclaration, VscodeUri } from './vscode-types.ts';
import type { StoreScope } from './store-control.ts';

type Host = Pick<InternalLayerHost, 'account' | 'context' | 'projects' | 'vscode'>;
function storeConsoleUrl(origin:string,entryId:string){
  const url=new URL(storeProjectConsolePath(entryId),origin);
  if(url.hostname==='127.0.0.1' && url.port==='7126')url.hostname='localhost';
  return url.href;
}
interface Binding { origin: string; entryId: string }
const UUID_PATTERN = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const STORE_PROJECT_DETAILS_CONTEXT = 'studio.storeProjectDetails';
const revisionStatuses = ['draft', 'pending', 'approved', 'rejected', 'withdrawn'] as const;
type RevisionStatus = typeof revisionStatuses[number];
type ReviewStatus = RevisionStatus | 'unsubmitted' | 'unverified';
interface ProfileFields { title: string; description: string; usesSystemAI: boolean }
type Publication = { action: 'status' | 'apply' } | { action: 'submitCode'; version: string }
  | { action: 'submitProfile'; revisionId: string } | ({ action: 'saveProfile'; revisionId?: string } & ProfileFields);
type StoreReviewRevision = { id: string; status: RevisionStatus; reason?: string; content?: ProfileFields & {
  version: string; avatarMediaId?: string | null; backgroundMediaId?: string | null; backgroundColor?: string | null;
  mediaIds?: string[]; projectCard?: StudioProjectDeclaration['projectCard'];
} } | null;
type StoreEditorMode = 'edit' | 'prefill';
interface StoreProjectDetails {
  uri: string;
  developerName?: string;
  entryId?: string;
  status?: 'notApplied' | 'checking' | 'unverified' | 'listed';
  review?: { profile: ReviewStatus; code: ReviewStatus };
  canEditProfile?: boolean;
  canPrefillProfile?: boolean;
  canSubmitVersion?: boolean;
  codeReviewUrl?: string;
  consoleUrl?: string;
  listingUrl?: string;
}
interface OwnedStoreProject {
  entryId: string;
  developerName?: string | null;
  readyToList?: boolean;
  codeReviewValid?: boolean;
  canPublish: boolean;
  listed: boolean;
  latestRevision: StoreReviewRevision;
  latestCode: StoreReviewRevision;
  current?: { version: string } | null;
}

function reviewStatus(revision: StoreReviewRevision): ReviewStatus {
  if (revision === null) return 'unsubmitted';
  return revision && revisionStatuses.includes(revision.status) ? revision.status : 'unverified';
}

function approvedCode(owned: OwnedStoreProject, version: unknown): boolean {
  return typeof version === 'string' && owned.latestCode?.status === 'approved' && owned.latestCode.content?.version === version
    && (owned.codeReviewValid ?? (owned.listed || owned.readyToList === true || !owned.current));
}

function readStoreBinding(input: unknown): Binding | undefined {
  const value = input as Partial<Binding> | undefined;
  return value && typeof value.origin === 'string' && typeof value.entryId === 'string' && UUID_PATTERN.test(value.entryId)
    ? { origin: value.origin, entryId: value.entryId.toLowerCase() } : undefined;
}

function declarationCard(declaration: StudioProjectDeclaration) {
  const card = declaration.projectCard ?? declaration.entries.find(entry => entry.entryId === declaration.defaultEntry)?.projectCard;
  if (!card) return undefined;
  const { icon, iconColor, iconBackgroundColor } = card;
  return { icon, iconColor, iconBackgroundColor };
}

function fitProfileText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

async function readProjectReadme(directory: string): Promise<string | undefined> {
  const files = await readdir(directory, { withFileTypes: true });
  const readme = ['readme.md', 'readme.markdown', 'readme'].map(name => files.find(file => file.isFile() && file.name.toLowerCase() === name)).find(Boolean);
  if (!readme) return;
  const handle = await open(join(directory, readme.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) return;
    // Read enough UTF-8 to detect whether the text exceeds the form's limit.
    const buffer = Buffer.alloc((storeProfileDescriptionLimit + 1) * 4);
    const { bytesRead } = await handle.read(buffer);
    const markdown = buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/u, '');
    return markdown.trim() ? markdown : undefined;
  } finally { await handle.close(); }
}

export function registerStorePublisher({ account, context, projects, vscode }: Host) {
  const zh = vscode.env.language.startsWith('zh');
  const localized = (chinese: string, english: string) => zh ? chinese : english;
  const versionPattern = /^\d+\.\d+\.\d+$/;
  const activeWrites = new Set<Publication['action']>();
  let openingProfile = false;
  const lifetime = new AbortController();
  const workspace = vscode.workspace;
  const sourceFolders = () => workspace.workspaceFolders?.filter(item => item.uri.scheme === 'file') ?? [];
  const manifestPath = (directory: string) => join(directory, 'steamharness.json');
  const releasePath = (directory: string) => join(directory, 'steamharness.release.json');
  const isDirty = (filename: string) => workspace.textDocuments?.some(doc => doc.uri.fsPath === filename && doc.isDirty);
  const requestedProjectUri = (target: unknown) => target && typeof target === 'object' && 'uri' in target ? target.uri : undefined;
  const pageUrl = (origin: string, publish: boolean, binding?: Binding, version?: unknown) => storeUrl({
    serverUrl: origin, configuredUrl: process.env.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL, publish, surface: 'web',
    project: binding && { id: binding.entryId, version: typeof version === 'string' && versionPattern.test(version) ? version : undefined },
  });

  const isSource = async (directory: string, manifest: { id?: unknown; storeInstall?: unknown; distribution?: unknown; builtinRelease?: unknown }) => {
    if (manifest.storeInstall || manifest.distribution || manifest.builtinRelease || typeof manifest.id !== 'string' || !UUID_PATTERN.test(manifest.id)) return false;
    return lstat(releasePath(directory)).then(() => false, error => {
      if (error.code === 'ENOENT') return true;
      throw error;
    });
  };

  const readOwnedProject = async (binding: Binding, connection: ProjectConnection, signal: AbortSignal) => {
    try {
      const request = accountRequest(account, connection);
      if (binding.origin !== request.origin) return undefined;
      const response = await request.fetch(`/api/store/projects/${binding.entryId}?pageSize=1`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      const data = await responseData<OwnedStoreProject>(response);
      request.check();
      return !signal.aborted && data.entryId === binding.entryId && typeof data.listed === 'boolean' && typeof data.canPublish === 'boolean' ? data : undefined;
    } catch {
      return undefined;
    }
  };

  const readWorkspaceProject = async (uri: VscodeUri) => {
    const file = manifestPath(uri.fsPath);
    if (!(await lstat(file)).isFile()) return undefined;
    const source = await readFile(file, 'utf8');
    const manifest = JSON.parse(source);
    const installed = manifest.storeInstall !== undefined;
    if (!installed && !await isSource(uri.fsPath, manifest)) return undefined;
    const binding = readStoreBinding(installed ? manifest.storeInstall : manifest.store);
    const status: StoreProjectDetails['status'] = binding ? 'checking' : installed || manifest.store !== undefined ? 'unverified' : 'notApplied';
    const details: StoreProjectDetails = { uri: uri.toString(), entryId: binding?.entryId, status };
    return { file, source, details, binding, installed, version: manifest.version as unknown };
  };

  const lookup = async (project: NonNullable<Awaited<ReturnType<typeof readWorkspaceProject>>>, origin: string, connection: ProjectConnection | undefined, signal: AbortSignal): Promise<StoreProjectDetails> => {
    const { details, binding, file, installed, version } = project;
    if (!binding) return details;
    const unavailable = { ...details, status: 'unverified' } as const;
    if (!workspace.isTrusted || binding.origin !== origin || isDirty(file)) return unavailable;
    const owned = !installed && connection && await readOwnedProject(binding, connection, signal);
    if (owned) {
      const editable = owned.canPublish && owned.latestRevision?.status !== 'pending';
      const pendingCode = owned.latestCode?.status === 'pending' ? owned.latestCode : undefined;
      const reviewId = pendingCode?.id;
      return {
        uri: details.uri, entryId: binding.entryId,
        developerName: storeDeveloperName(owned.developerName),
        review: { profile: reviewStatus(owned.latestRevision), code: reviewStatus(owned.latestCode) },
        canEditProfile: editable && !!owned.latestRevision,
        canPrefillProfile: editable && !!projects?.readProjectDeclaration,
        canSubmitVersion: owned.canPublish && !!projects?.packProject && !pendingCode && !approvedCode(owned, version)
          && !(owned.listed && owned.current?.version === version),
        codeReviewUrl: typeof reviewId === 'string' && UUID_PATTERN.test(reviewId)
          ? publicationUrl(origin, ['store', 'submissions', reviewId]) : undefined,
        consoleUrl: pageUrl(origin, true, binding, version),
        listingUrl: owned.listed ? pageUrl(origin, false, binding) : undefined,
      };
    }
    if (signal.aborted) return unavailable;
    try {
      const result = await fetch(`${origin}/api/store/entries/${binding.entryId}`, {
        credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      if (!result.ok) { await result.body?.cancel(); return unavailable; }
      const entry = await responseData<{ id: string; developerName?: string | null }>(result);
      if (entry.id === binding.entryId) return { ...details, status: 'listed', developerName: storeDeveloperName(entry.developerName),
        listingUrl: pageUrl(origin, false, binding) };
    } catch { /* An unavailable public listing discloses no private status. */ }
    return unavailable;
  };

  let available: StoreProjectDetails[] = [];
  let contextValue = '[]';
  let validation: AbortController | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const showStoreDetails = (details: StoreProjectDetails[]) => {
    const key = JSON.stringify(details);
    if (contextValue === key) return;
    contextValue = key;
    available = details;
    void vscode.commands.executeCommand('setContext', STORE_PROJECT_DETAILS_CONTEXT, details.length ? details : undefined)
      .then(undefined, () => undefined);
  };
  const refreshStoreDetails = (invalidate = true) => {
    if (lifetime.signal.aborted) return;
    validation?.abort();
    clearTimeout(refreshTimer);
    if (invalidate) showStoreDetails([]);
    const candidates = sourceFolders();
    if (!candidates.length) return;
    const connection = account?.getConnection?.();
    const controller = validation = new AbortController();
    const scope = account?.getAccountScopeKey?.();
    const current = () => {
      const active = account?.getConnection?.();
      return !controller.signal.aborted && scope === account?.getAccountScopeKey?.()
        && active?.accessToken === connection?.accessToken && active?.serverUrl === connection?.serverUrl;
    };
    refreshTimer = setTimeout(() => {
      void (async () => {
        const origin = selectedStoreServer(account);
        const folders = await Promise.all(candidates.map(({ uri }) => readWorkspaceProject(uri).catch(() => undefined)));
        if (!current()) return;
        const selected = folders.filter(project => project !== undefined);
        if (invalidate) showStoreDetails(selected.map(project => project.details));
        const details = await Promise.all(selected.map(project => lookup(project, origin, connection, controller.signal)
          .catch((): StoreProjectDetails => ({ ...project.details, status: 'unverified' }))));
        if (current()) showStoreDetails(details);
      })().catch(() => undefined);
    }, 75);
  };
  const onManifestChange = (uri: VscodeUri) => {
    if (uri.scheme === 'file' && sourceFolders().some(folder => uri.fsPath === manifestPath(folder.uri.fsPath) || uri.fsPath === releasePath(folder.uri.fsPath))) {
      refreshStoreDetails();
    }
  };
  const watcher = workspace.createFileSystemWatcher?.('**/steamharness*.json');
  const listeners = [
    watcher, watcher?.onDidCreate(onManifestChange), watcher?.onDidChange(onManifestChange), watcher?.onDidDelete(onManifestChange),
    workspace.onDidChangeTextDocument?.(event => onManifestChange(event.document.uri)),
    workspace.onDidCloseTextDocument?.(document => onManifestChange(document.uri)),
    workspace.onDidChangeWorkspaceFolders?.(() => refreshStoreDetails()), workspace.onDidGrantWorkspaceTrust?.(() => refreshStoreDetails()),
    account?.onDidChange?.(() => refreshStoreDetails()),
    vscode.window.onDidChangeWindowState?.(state => { if (state.focused) refreshStoreDetails(false); }),
  ];
  context.subscriptions.push({ dispose: () => {
    lifetime.abort();
    validation?.abort();
    clearTimeout(refreshTimer);
    for (const listener of listeners) listener?.dispose();
    showStoreDetails([]);
  } });

  const permissionError = () => new Error(localized('无法验证当前账号对该 Store 条目的发布权限。', 'Could not verify the current account’s permission to publish this Store entry.'));
  const openStorePage = async (target?: unknown, mode: 'console' | StoreEditorMode = 'console') => {
    const requested = requestedProjectUri(target);
    const candidates = sourceFolders();
    const folder = typeof requested === 'string' ? candidates.find(item => item.uri.toString() === requested)
      : candidates.length === 1 ? candidates[0] : undefined;
    const origin = selectedStoreServer(account);
    const project = workspace.isTrusted && folder && await readWorkspaceProject(folder.uri).catch(() => undefined);
    const open = async (url: string) => { await vscode.env.openExternal(vscode.Uri.parse(url)); };
    if (!project || project.installed || !project.binding || isDirty(project.file)) {
      if (requested || mode !== 'console') throw permissionError();
      await open(pageUrl(origin, true));
      return;
    }
    const { binding, file, source, version } = project;
    const connection = account?.getConnection?.();
    const owned = connection && await readOwnedProject(binding, connection, lifetime.signal);
    if (!owned) throw permissionError();
    const request = accountRequest(account, connection);
    const assertCurrent = async () => {
      lifetime.signal.throwIfAborted();
      if (!workspace.isTrusted || isDirty(file) || !sourceFolders().some(item => item.uri.toString() === project.details.uri) || await readFile(file, 'utf8') !== source) {
        throw permissionError();
      }
      request.check();
    };
    if (mode !== 'console') {
      if (!owned.canPublish) throw permissionError();
      const pending = () => new Error(localized('商店资料正在审核，请在发布控制台查看进度。', 'The Store profile is in review. View its progress in the publishing console.'));
      if (owned.latestRevision?.status === 'pending') throw pending();
      if (mode === 'edit') {
        if (!owned.latestRevision) throw new Error(localized('商店还没有可编辑的资料。', 'There is no saved Store profile to edit yet.'));
        await assertCurrent();
        await open(new URL(storeProjectEditorPath(binding.entryId), request.origin).href);
        return;
      }
      if (!projects?.readProjectDeclaration) throw permissionError();
      const directory = folder.uri.fsPath;
      const [declaration, readme] = await Promise.all([projects.readProjectDeclaration(directory), readProjectReadme(directory)]);
      const description = readme ?? declaration.description?.trim();
      await assertCurrent();
      const response = await request.fetch(`/api/store/projects/${binding.entryId}/profile-prefills`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: fitProfileText(declaration.name.trim(), storeProfileTitleLimit),
          description: description ? fitProfileText(description, storeProfileDescriptionLimit) : undefined,
          projectCard: declarationCard(declaration) }),
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]),
      }).catch(error => { throw error instanceof StudioHttpError && error.status === 409 ? pending() : error; });
      const result = await responseData<{ id: string }>(response);
      if (typeof result.id !== 'string' || !UUID_PATTERN.test(result.id)) throw new Error(localized('无法打开预填的商店资料。', 'Could not open the prefilled Store profile.'));
      await assertCurrent();
      await open(new URL(storeProjectEditorPath(binding.entryId, result.id), request.origin).href);
      if (description && description.length > storeProfileDescriptionLimit) {
        void vscode.window.showWarningMessage(localized('项目介绍超出商店正文上限，已预填前 30,000 个字符。', 'The project description exceeds the Store limit. The first 30,000 characters were prefilled.'));
      }
      return;
    }
    // Only opening the console can seed an existing application. Status refreshes are read-only.
    if (owned.canPublish && owned.latestRevision === null && owned.latestCode === null && projects?.readProjectDeclaration) {
      const declaration = await projects.readProjectDeclaration(folder.uri.fsPath).catch(() => undefined);
      const projectCard = declaration && declarationCard(declaration);
      if (projectCard) {
        await assertCurrent();
        await request.fetch(`/api/store/projects/${binding.entryId}/project-card`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(projectCard),
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]),
        }).then(response => response.body?.cancel()).catch(() => undefined);
      }
    }
    await assertCurrent();
    await open(pageUrl(request.origin, true, binding, version));
  };

  const run = async (operation: Publication | { action: 'submitCode'; version?: undefined }, target?: unknown, control?: { directory: string; scope: StoreScope }) => {
    const mode = operation.action;
    const otherReview = mode === 'submitCode' ? 'submitProfile' : mode === 'submitProfile' ? 'submitCode' : undefined;
    if (mode !== 'status' && activeWrites.size && !(otherReview && activeWrites.size === 1 && activeWrites.has(otherReview))) {
      if (control) throw new Error(localized('商店发布操作进行中，请稍后重试。', 'Store publication is busy. Try again later.'));
      return;
    }
    if (mode !== 'status') activeWrites.add(mode);
    try {
      const requestedUri = requestedProjectUri(target);
      const candidates = sourceFolders();
      const selectable = mode === 'submitCode' ? candidates.filter(item => available.some(project => project.uri === item.uri.toString() && project.canSubmitVersion)) : candidates;
      const folder = control ? { uri: vscode.Uri.file(control.directory) } : typeof requestedUri === 'string'
        ? candidates.find(item => item.uri.toString() === requestedUri)
        : candidates.length === 1 ? candidates[0] : (await vscode.window.showQuickPick?.(
          selectable.map(item => ({ label: item.name, detail: item.uri.fsPath, item })),
          { title: localized('选择源码项目', 'Choose a source project') },
        ))?.item;
      if (!vscode.workspace.isTrusted || folder?.uri.scheme !== 'file') {
        throw new Error(localized('请打开并信任一个项目源码目录。', 'Open and trust a source project folder.'));
      }
      const directory = folder.uri.fsPath;
      const filename = manifestPath(directory);
      const file = await lstat(filename);
      const manifestChanged = () => new Error(localized('项目清单已更改，请保存后重试。', 'The manifest changed. Save it and try again.'));
      const dirty = () => isDirty(filename);
      if (!file.isFile() || dirty()) throw manifestChanged();
      const source = await readFile(filename, 'utf8');
      const manifest = JSON.parse(source);
      if (!await isSource(directory, manifest)) {
        throw new Error(localized('请选择具有有效本地 UUID 的源码项目。', 'Choose a source project with a valid local UUID.'));
      }
      const binding = readStoreBinding(manifest.store);
      const base = { kind: 'source', projectDir: directory, projectId: manifest.id, name: manifest.name, version: manifest.version };
      if (mode === 'status' && manifest.store === undefined) return { ...base, status: 'notApplied', signedIn: !!account?.getConnection?.() };
      if (mode !== 'apply' && !binding) throw new Error(localized('请先检查商店绑定并申请发布项目。', 'Check the Store binding and request publication first.'));
      if (mode === 'submitCode' && (!projects?.packProject || typeof manifest.version !== 'string' || !versionPattern.test(manifest.version)
        || manifest.version.length > 64 || (control && operation.version !== manifest.version))) {
        throw new Error(localized('请填写 x.y.z 格式的版本并准备好项目运行时。', 'Set an x.y.z version and prepare the project runtime.'));
      }
      const currentConnection = account?.getConnection?.() ?? (!control && mode === 'apply' ? await account?.connect?.() : undefined);
      if (!currentConnection) {
        if (control) throw new Error(localized('请先登录 Studio。', 'Sign in to Studio first.'));
        return;
      }
      const connection = { ...currentConnection };
      const origin = selectedStoreServer(account);
      const attemptKey = `studio.store.application.${createHash("sha256").update(JSON.stringify([origin, account?.getAccountScopeKey?.() ?? "", directory])).digest("hex")}`;
      if (manifest.store !== undefined && binding?.origin !== origin) {
        throw new Error(localized('项目的 Store 凭证与当前连接不匹配，请检查项目清单和登录环境。', 'The project binding does not match the current Store. Check the manifest and sign-in environment.'));
      }
      const projectTarget = { uri: folder.uri.toString() };
      if (mode === 'apply' && binding && !control) { await openStorePage(projectTarget); return; }
      const changed = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, changed.signal, ...(control ? [control.scope.signal] : [])]);
      const assertCurrent = async () => {
        signal.throwIfAborted();
        control?.scope.check();
        if (!workspace.isTrusted || (control ? await realpath(directory) !== directory : !sourceFolders().some(item => item.uri.fsPath === directory))
          || dirty() || !(await lstat(filename)).isFile() || await readFile(filename, 'utf8') !== source || !await isSource(directory, manifest)) throw manifestChanged();
        const active = account?.getConnection?.();
        if (active?.accessToken !== connection.accessToken || active?.serverUrl !== connection.serverUrl) {
          throw new Error(localized('登录账号已更改，请重试。', 'The signed-in account changed. Try again.'));
        }
        signal.throwIfAborted();
        control?.scope.check();
      };
      const owned = binding && await readOwnedProject(binding, connection, signal);
      await assertCurrent();
      const latest = owned?.latestRevision;
      const previous = latest?.content;
      const reviewUrl = (id: string) => publicationUrl(origin, ['store', 'submissions', id]);
      const stale = () => new Error(localized('商店资料已变化，请重新查询后再操作。', 'The Store profile changed. Check its status and try again.'));
      if (binding) {
        if (!owned) throw permissionError();
        if (mode === 'status' || mode === 'apply') {
          const review = (revision: StoreReviewRevision) => ({ status: reviewStatus(revision), revisionId: revision?.id,
            reason: revision?.reason, reviewUrl: revision && UUID_PATTERN.test(revision.id) ? reviewUrl(revision.id) : undefined });
          return { ...base, entryId: binding.entryId, status: 'bound', developerName: storeDeveloperName(owned.developerName),
            listed: owned.listed, canPublish: owned.canPublish,
            readyToList: owned.readyToList === true,
            nextAction: !owned.canPublish ? undefined : owned.readyToList ? 'confirmListingInConsole'
              : owned.latestCode?.status === 'approved' && owned.codeReviewValid === false ? 'resubmitCode' : undefined,
            profile: { ...review(owned.latestRevision), title: previous?.title, description: previous?.description, usesSystemAI: previous?.usesSystemAI },
            code: { ...review(owned.latestCode), version: owned.latestCode?.content?.version, approvalValid: owned.codeReviewValid }, listedVersion: owned.current?.version,
            consoleUrl: storeConsoleUrl(origin, binding.entryId) };
        }
        if (!owned?.canPublish) {
          refreshStoreDetails();
          throw permissionError();
        }
        if (mode === 'submitCode' && owned.latestCode?.status === 'pending') {
          refreshStoreDetails(false);
          throw new Error(localized('已有代码版本正在审核。可在项目详情中查看进度。', 'A code version is already in review. View its progress in Project Details.'));
        }
        if (mode === 'submitCode' && owned.readyToList && owned.latestCode?.content?.version === manifest.version) {
          throw new Error(localized('资料和代码已通过审核，请到控制台确认上架。', 'Both reviews passed. Confirm listing in the Console.'));
        }
        if (mode === 'submitCode' && owned.listed && owned.current?.version === manifest.version) {
          throw new Error(localized('该版本已上架。', 'This version is already listed.'));
        }
        if (mode === 'submitCode' && approvedCode(owned, manifest.version)) {
          throw new Error(localized('该版本代码已通过审核，请检查资料审核进度，无需重复上传。',
            'This code version is already approved. Check the profile review instead of uploading again.'));
        }
        if (mode === 'saveProfile' || mode === 'submitProfile') {
          if (latest === undefined || latest?.status === 'pending' || latest?.id !== operation.revisionId || (latest && !previous)
            || (mode === 'submitProfile' && latest?.status !== 'draft')) throw stale();
          if (mode === 'saveProfile' && (operation.title.length > storeProfileTitleLimit || operation.description.length > storeProfileDescriptionLimit)) {
            throw new Error(localized('商店标题或介绍过长。', 'The Store title or description is too long.'));
          }
        }
      }
      // Studio Control has already passed the conversation's tool approval gate.
      const confirm = mode === 'apply' ? localized('申请发布项目', 'Request Store Publication') : localized('提交版本审核', 'Submit Version for Review');
      if (!control) {
        const preview = async () => {
          const request = accountRequest(account, connection);
          const response = await request.fetch('/api/store/publisher/developer', {
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          });
          return (await responseData<{ developerName?: string | null }>(response)).developerName;
        };
        // Older servers have no preview endpoint. Keep the confirmation and the existing upload checks.
        const developer = mode === 'apply'
          ? await (vscode.window.withProgress
            ? vscode.window.withProgress({ location: 15, title: t('Checking the public developer name…') }, preview)
            : preview()).then(value => value, () => undefined)
          : owned?.developerName;
        await assertCurrent();
        const name = storeDeveloperName(developer);
        const attribution = name || developer === null
          ? t('Public developer name · {0}', name ?? t('Not provided'))
          : t('The Store will show the publishing account’s username or display name as the developer.');
        const description = mode === 'apply'
          ? localized('Store 将登记项目名称、头像和入口信息，并把条目 ID 写入项目清单。', 'Store will register the name, avatar and entry declaration and write its entry ID to the manifest.')
          : localized('Studio 将打包当前源码项目，并把此版本提交给 Store 审核。', 'Studio will pack this source project and submit the selected version to Store for review.');
        const prompt = mode === 'submitCode' ? `${confirm} ${manifest.version}` : confirm;
        const detail = `${manifest.name}\n${directory}\n${origin}\n${attribution}\n\n${description}`;
        if (await vscode.window.showWarningMessage(prompt, { modal: true, detail }, confirm) !== confirm) return { status: 'cancelled' };
      }
      const subscription = account?.onDidChange?.(() => {
        const active = account.getConnection?.();
        if (active?.accessToken !== connection.accessToken || active?.serverUrl !== connection.serverUrl) changed.abort();
      });
      try {
        await assertCurrent();
        const invalidResponse = () => new Error(localized('商店返回的信息无效，请先查询状态。', 'Invalid Store response. Check the status before retrying.'));
        const work = async () => {
          const request = async (path: string, contentType: string, body: string | Uint8Array<ArrayBuffer>) => {
            await assertCurrent();
            const response = await fetch(`${origin}/api/store/projects${path}`, {
              method: 'POST', redirect: 'error', body,
              signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
              headers: { Authorization: `Bearer ${connection.accessToken}`, 'Content-Type': contentType, Accept: 'application/json' },
            });
            const result = await response.json().catch(() => undefined) as { errCode?: number; data?: {
              code?: string; entryId?: string; requestId?: string; id?: string; status?: string; submit?: boolean; developerName?: string | null;
            } } | undefined;
            await assertCurrent();
            if (!response.ok || result?.errCode !== 0) {
              const code = result?.data?.code;
              const messages: Record<string, string> = {
                profileApprovalRequired: localized('当前服务器要求先通过资料审核。', 'This server requires profile approval first.'),
                immutableVersion: localized('该版本已发布，请使用新的版本号。', 'This version is already published. Use a new version number.'),
                pendingRevision: localized('已有版本在审核中，或此版本已发布。', 'A version is pending review, or this version is already published.'),
                storePublishPermissionRequired: localized('当前账号需要 Store 发布权限。', 'Your account needs permission to publish to Store.'),
              };
              throw new Error((typeof code === 'string' ? messages[code] : undefined) ?? `${localized('Store 请求失败', 'Store request failed')} (${response.status})`);
            }
            return result.data;
          };
          if (mode === 'apply') {
            const declaration = await projects?.readProjectDeclaration?.(directory);
            if (!declaration) throw new Error(localized('无法读取项目入口。', 'The project entries are unavailable.'));
            const requestId = context.globalState?.get<string>(attemptKey) ?? randomUUID();
            await context.globalState?.update(attemptKey, requestId);
            const data = await request('/apply', 'application/json', JSON.stringify({
              requestId, name: declaration.name, entries: declaration.entries, defaultEntry: declaration.defaultEntry,
              projectCard: declarationCard(declaration),
            }));
            if (typeof data?.entryId !== 'string' || !UUID_PATTERN.test(data.entryId) || data.requestId !== requestId) {
              throw new Error(localized('Store 返回的项目身份无效。', 'Store returned an invalid project identity.'));
            }
            const temporary = join(dirname(filename), `.steamharness-store-${randomUUID()}.tmp`);
            try {
              const indent = /\n([\t ]+)\S/.exec(source)?.[1] ?? '  ';
              const content = JSON.stringify({ ...manifest, store: { origin, entryId: data.entryId } }, null, indent) + '\n';
              await writeFile(temporary, source.includes('\r\n') ? content.replaceAll('\n', '\r\n') : content, { flag: 'wx', mode: file.mode & 0o777 });
              await assertCurrent();
              await rename(temporary, filename);
              refreshStoreDetails();
              await context.globalState?.update(attemptKey, undefined);
              return { status: 'bound', entryId: data.entryId, projectDir: directory, developerName: storeDeveloperName(data.developerName) };
            } finally { await rm(temporary, { force: true }); }
          } else if (mode === 'saveProfile' || mode === 'submitProfile') {
            const { entryId } = binding!;
            // A draft can change in place between lookup and submission.
            const current = await readOwnedProject(binding!, connection, signal);
            if (!current?.canPublish || JSON.stringify(current.latestRevision) !== JSON.stringify(latest)) throw stale();
            if (mode === 'submitProfile') {
              const revisionId = operation.revisionId;
              const data = await request(`/${entryId}/revisions/${revisionId}/submit`, 'application/json', '{}');
              if (data?.submit !== true) throw invalidResponse();
              refreshStoreDetails(false);
              return { status: 'pending', kind: 'profile', entryId, revisionId, developerName: storeDeveloperName(current.developerName), reviewUrl: reviewUrl(revisionId) };
            }
            const editing = latest?.status === 'draft';
            const data = await request(`/${entryId}/draft${editing ? '' : '?newDraft=1'}`, 'application/json', JSON.stringify({
              revisionId: editing ? latest.id : undefined,
              title: operation.title, description: operation.description, usesSystemAI: operation.usesSystemAI,
              avatarMediaId: previous?.avatarMediaId, backgroundMediaId: previous?.backgroundMediaId,
              backgroundColor: previous?.backgroundColor, mediaIds: previous?.mediaIds, projectCard: previous?.projectCard,
            }));
            if (!data?.id || !UUID_PATTERN.test(data.id) || data.entryId !== entryId || (editing && data.id !== latest.id)
              || (data.status !== 'draft' && data.status !== 'approved')) throw invalidResponse();
            refreshStoreDetails(false);
            return { status: data.status, kind: 'profile', entryId, revisionId: data.id, developerName: storeDeveloperName(data.developerName) };
          } else {
            const temporary = await mkdtemp(join(tmpdir(), 'steamharness-store-'));
            try {
              const archive = join(temporary, 'project.tgz');
              try { await projects!.packProject!(directory, archive, signal); }
              catch (error) {
                if (!control) throw error;
                signal.throwIfAborted();
                throw new Error(localized('商店项目打包失败，请检查源码和项目运行环境。', 'Store packaging failed. Check the project source and runtime.'));
              }
              if ((await lstat(archive)).size > 100 * 1024 * 1024) throw new Error(localized('项目包超过 100 MB。', 'The project archive exceeds 100 MB.'));
              const bytes = await readFile(archive);
              try { readStoreArchive(bytes); }
              catch {
                throw new Error(localized('未上传：请检查项目包格式、私有文件、疑似密钥和 .steamharnessignore 规则。',
                  'Not uploaded. Check the archive format, private files, potential secrets and .steamharnessignore rules.'));
              }
              const data = await request(`/${binding!.entryId}/code?version=${encodeURIComponent(manifest.version)}`, 'application/gzip', new Uint8Array(bytes));
              if (!data?.id || !UUID_PATTERN.test(data.id)) throw invalidResponse();
              refreshStoreDetails(false);
              return { status: 'pending', kind: 'code', entryId: binding!.entryId, version: manifest.version, revisionId: data.id,
                developerName: storeDeveloperName(data.developerName ?? owned?.developerName), reviewUrl: reviewUrl(data.id) };
            } finally { await rm(temporary, { recursive: true, force: true }); }
          }
        };
        if (control) return await work();
        const result = await (vscode.window.withProgress ? vscode.window.withProgress({ location: 15, title: confirm }, work) : work());
        const consoleLabel = localized('打开发布控制台', 'Open Publishing Console');
        const message = mode === 'apply' ? localized('已将 Store 凭证写入项目清单。', 'Saved the Store binding to the project manifest.') : localized('版本已提交 Store 审核。', 'Submitted the version for Store review.');
        const summary = result?.developerName ? `${message} ${t('Developer · {0}', result.developerName)}` : message;
        if (await vscode.window.showInformationMessage(summary, consoleLabel) === consoleLabel) await openStorePage(projectTarget);
      } finally { subscription?.dispose(); }
    } catch (error) {
      if (control) throw error;
      if (!lifetime.signal.aborted) await vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
    } finally { activeWrites.delete(mode); }
  };
  const openProfile = async (target: unknown, mode: StoreEditorMode) => {
    if (openingProfile) return;
    openingProfile = true;
    try { await openStorePage(target, mode); }
    catch (error) {
      if (!lifetime.signal.aborted) void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
    } finally { openingProfile = false; }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('studio.publishProjectToStore', target => run({ action: 'apply' }, target)),
    vscode.commands.registerCommand('studio.submitStoreProjectVersion', target => run({ action: 'submitCode' }, target)),
    vscode.commands.registerCommand('studio.openStorePublishingConsole', target => openStorePage(target).catch(error => {
      if (!lifetime.signal.aborted) void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
    })),
    vscode.commands.registerCommand('studio.editStoreProjectProfile', target => openProfile(target, 'edit')),
    vscode.commands.registerCommand('studio.prefillStoreProjectProfile', target => openProfile(target, 'prefill')),
  );
  refreshStoreDetails();
  return (directory: string, operation: Publication, scope: StoreScope) => run(operation, undefined, { directory, scope });
}
