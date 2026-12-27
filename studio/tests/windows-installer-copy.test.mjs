import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import capabilities from '../config/capabilities.json' with { type: 'json' };

const win32 = new URL('../upstream/vscode/build/win32/', import.meta.url);
const translations = new URL('i18n/', win32);
const upstreamBrand = /\b(?:Visual Studio Code|VS Code)\b|code\.visualstudio\.com/iu;

test('Windows setup uses product metadata and localized messages without changing the privilege check', async () => {
  const setup = await readFile(new URL('code.iss', win32), 'utf8');
  const directives = setup.split(/\r?\n/u).filter(line => !line.trimStart().startsWith('//')).join('\n');
  assert.doesNotMatch(directives, upstreamBrand);
  for (const [field, definition] of Object.entries({ AppPublisher: 'Publisher', AppPublisherURL: 'PublisherUrl', AppSupportURL: 'SupportUrl', AppUpdatesURL: 'UpdatesUrl' })) {
    assert.ok(directives.includes(`${field}={#${definition}}`), field);
  }
  assert.match(directives, /PrivilegesRequired=lowest/u);
  assert.match(directives, /if not WizardSilent\(\) and IsAdmin\(\) then begin\s+if MsgBox\(ExpandConstant\('\{cm:UserInstallerElevated,\{#NameLong\}\}'\), mbError, MB_OKCANCEL\) = IDCANCEL/u);
  assert.ok(directives.includes('{cm:ExistingSystemInstallation,{#NameLong}}'));
  assert.ok(directives.includes('{cm:UpdatingApplication,{#NameLong}}'));
});

test('Windows setup and update copy uses the product name in every installer language', async () => {
  const files = (await readdir(translations)).filter(file => /^messages\..+\.isl$/u.test(file));
  for (const locale of ['en', 'zh-cn', 'zh-tw']) {
    assert.ok(files.includes(`messages.${locale}.isl`), locale);
  }
  for (const file of files) {
    const text = await readFile(new URL(file, translations), 'utf8');
    assert.doesNotMatch(text, upstreamBrand, file);
    assert.match(text, /^UpdatingApplication=.*%1/mu, file);
    assert.match(text, /^UserInstallerElevated=.*%1.*%n%n.+/mu, file);
    assert.match(text, /^ExistingSystemInstallation=.*%1.*%n%n.+/mu, file);
  }
});

test('Windows setup owns progress during the restart and hands off only after a successful file swap', async () => {
  assert.deepEqual(capabilities.windowsUpdate, { backgroundStaging: true, restartProgress: true, relaunchAfterSuccess: true });
  const setup = await readFile(new URL('code.iss', win32), 'utf8');
  const startup = await readFile(new URL('../../src/vs/code/electron-main/main.ts', win32), 'utf8');
  const show = setup.slice(setup.indexOf('procedure ShowRestartProgress'), setup.indexOf('function ShouldRunAfterUpdate'));
  assert.match(show, /LockFileExists\(\).*SessionEndFileExists\(\).*CancelFileExists\(\) then\s+Exit;/u);
  assert.match(show, /CreateMutex\('\{#AppMutex\}-restarting'\)[\s\S]+CreateOutputMarqueeProgressPage[\s\S]+WizardForm\.Show;/u);
  assert.match(setup, /while CheckForMutexes\('\{#AppMutex\}'\) do[\s\S]+ShowRestartProgress\(\);[\s\S]+MB_RETRYCANCEL/u);
  assert.match(setup, /UpdaterStarted := Exec\([\s\S]+?ewWaitUntilTerminated[\s\S]+BackgroundUpdateSucceeded := UpdaterStarted and \(UpdateResultCode = 0\) and FileExists/u);
  assert.match(setup, /if not BackgroundUpdateSucceeded then begin[\s\S]+?Exit;\s+end;\s+DeleteFile\([^\n]+\s+CreateMutex\('\{#AppMutex\}-installed'\)/u);
  assert.match(setup, /Result := BackgroundUpdateSucceeded and \(not LockFileExists\(\) or ReopenAfterSwap\) and not SessionEndFileExists\(\) and not CancelFileExists\(\)/u);
  assert.match(setup, /ExtractFilePath\(ExpandConstant\('\{param:update\}'\)\) \+ '\{#AppMutex\}-reopen\.flag'/u);
  assert.match(setup, /SilentSwap := not IsVersionedUpdate\(\) and LockFileExists\(\);[\s\S]+?CreateMutex\('\{#AppMutex\}-applying'\)[\s\S]+?UpdaterStarted := Exec/u);
  assert.match(setup, /CreateMutex\('\{#AppMutex\}-installed'\)[\s\S]+?if SilentSwap and FileExists\(ReopenRequestFile\(\)\) then begin\s+ReopenAfterSwap := True;/u);
  assert.match(setup, /finally[\s\S]+?WizardForm\.Hide;\s+RestartPage\.Hide;/u);
  assert.match(setup, /function GetCustomSetupExitCode[\s\S]+?IsBackgroundUpdate\(\) and not BackgroundUpdateSucceeded then\s+Result := 1;/u);
  assert.match(startup, /mutex\.isActive\(.+?-restarting.+?\) && !mutex\.isActive\(.+?-installed/u);
  for (const locale of ['en', 'zh-cn', 'zh-tw']) {
    const messages = await readFile(new URL('messages.' + locale + '.isl', translations), 'utf8');
    for (const key of ['UpdateWillReopen', 'UpdateWaitingForExit', 'UpdateInstallFailed']) {
      assert.match(messages, new RegExp('^' + key + '=.*%1', 'mu'), locale);
    }
  }
});

test('a launch during a silent swap defers to setup once without blocking staging or the new executable', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-reopen-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = await readFile(new URL('../../src/vs/code/electron-main/main.ts', win32), 'utf8');
  const source = ts.createSourceFile('main.ts', text, ts.ScriptTarget.Latest, true);
  const method = source.statements.find(ts.isClassDeclaration).members.find(member => member.name?.getText(source) === 'checkInnoSetupMutex');
  const compiled = ts.transpileModule(`class Startup { ${method.getText(source)} } new Startup();`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const active = new Set(['studio-updating', 'studio-ready']);
  const startup = runInNewContext(compiled, {
    isWindows: true, isInnoSetupInstall: target => target === 'user', join: path.join,
    win32UpdateCachePath: () => directory, promises: { writeFile },
    require(id) { assert.equal(id, '@vscode/windows-mutex'); return { isActive: name => active.has(name) }; },
  });
  const product = { win32MutexName: 'studio', studioVersion: '1.0.0', target: 'user', win32VersionedUpdate: false };
  const request = path.join(directory, 'studio-reopen.flag');
  const messages = [];
  let releases = 0;
  const check = () => startup.checkInnoSetupMutex(product, { error: assert.fail, warn: message => messages.push(message) }, () => releases++);
  assert.equal(await check(), false, 'a prepared update may wait for hours');
  active.add('studio-restarting');
  assert.equal(await check(), true);
  assert.deepEqual(await readdir(directory), [], 'an explicit restart already owns the relaunch');
  active.delete('studio-restarting');
  active.add('studio-applying');
  assert.equal(await check(), true);
  assert.equal(await readFile(request, 'utf8'), '');
  await writeFile(request, 'existing');
  assert.equal(await check(), true);
  assert.equal(await readFile(request, 'utf8'), 'existing');
  assert.deepEqual(messages, []);
  active.add('studio-installed');
  assert.equal(await check(), false);
  assert.equal(releases, 3);
});
