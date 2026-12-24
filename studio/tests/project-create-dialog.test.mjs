import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { ROOT } from '../scripts/distribution.mjs';

const compiled = await build({
  entryPoints: [path.join(ROOT, 'upstream/vscode/src/vs/workbench/contrib/studioStart/browser/studioProjectCreateDialog.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'studioCreateDialog',
  loader: { '.css': 'empty' },
  write: false,
});

function createDialogFixture(t, options = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  window.TextEncoder ??= globalThis.TextEncoder;
  window.matchMedia ??= () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  window.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame ??= id => clearTimeout(id);
  const exports = window.eval(`${compiled.outputFiles[0].text}\nstudioCreateDialog;`);
  const host = document.getElementById('host');
  const validateCalls = [];
  const labels = {
    create: 'New Project',
    confirmCreate: 'Create',
    cancel: 'Cancel',
    projectType: 'Project Type',
    template: 'Project Template',
    starter: 'Minimal Project',
    examples: 'Examples',
    dependencyMode: 'Dependency mode',
    'dependency.studio': 'Follow Studio',
    'dependency.fixed': 'Fixed version',
    'dependency.npm': 'npm',
    'dependencyHint.studio': 'Use bundled Core and CLI.',
    'dependencyHint.fixed': 'Save archives in project.',
    'dependencyHint.npm': 'Pin latest npm version.',
    projectName: 'Project Name',
    projectNamePlaceholder: 'e.g. my-project',
    parentDirectory: 'Project Parent Folder',
    parentDirectoryPlaceholder: 'Choose folder',
    browse: 'Choose Folder',
    createLocation: 'Will create in {0}',
    validating: 'Validating Project',
    requiredName: 'Enter a project name.',
    requiredParent: 'Choose an existing parent folder.',
    invalidName: 'Choose a valid folder name.',
    nameLeadingDot: 'Project name cannot start with a dot (.).',
    nameTrailingDot: 'Project name cannot end with a dot (.).',
    nameInvalidChars: 'Project name cannot contain path separators or reserved characters (<>:"/\\|?*).',
    nameReserved: 'Project name cannot use a reserved system name (such as CON, NUL, or AUX).',
    nameTooLong: 'Project name is too long (maximum 120 characters).',
    'type.workflow': 'Workflow',
    'type.bot': 'Bot',
    'type.kanban': 'Kanban',
    ...options.labels,
  };
  const templates = options.templates ?? [
    { id: 'starter-a', projectType: 'workflow', kind: 'starter', name: 'Starter A', description: 'Minimal A' },
    { id: 'example-b', projectType: 'workflow', kind: 'example', name: 'Example B', description: 'Demo B' },
    { id: 'bot-a', projectType: 'bot', kind: 'starter', name: 'Bot A', description: 'Minimal Bot' },
  ];
  const commands = {
    async executeCommand(id, ...args) {
      if (id === 'studio.internalValidateProjectCreation') {
        validateCalls.push(args[0]);
        return options.validate ? options.validate(args[0]) : {};
      }
      if (id === 'studio.internalChooseProjectParent') {
        return options.browse ? options.browse(args[0]) : undefined;
      }
      return undefined;
    },
  };
  const dialog = new exports.StudioProjectCreateDialog(
    { templates, labels, parentDirectory: options.parentDirectory ?? '/projects' },
    commands,
    { softDispatch: () => ({ kind: 0 }) },
    { activeContainer: host },
    { setWindowDimmed() {} },
  );
  t.after(() => dialog.dispose());
  const resultPromise = dialog.show();
  const root = host.querySelector('.studio-create-dialog');
  const nameInput = root.querySelector('[data-field="projectName"]');
  const parentInput = root.querySelector('[data-field="parentDirectory"]');
  const nameField = nameInput.closest('.studio-create-field');
  const parentField = parentInput.closest('.studio-create-field');
  const error = root.querySelector('.studio-create-error');
  const preview = root.querySelector('.studio-create-preview');
  const modeHint = root.querySelector('.studio-create-mode-hint');
  const createButton = root.querySelector('.dialog-buttons .monaco-button:not(.secondary)');
  const setValue = (input, value) => {
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  return {
    window, document, exports, dialog, resultPromise, root,
    nameInput, parentInput, nameField, parentField, error, preview, modeHint, createButton,
    validateCalls, setValue, wait,
  };
}

test('validateProjectNameLocally and joinProjectDestination cover edge cases', async t => {
  const f = createDialogFixture(t);
  const { validateProjectNameLocally, joinProjectDestination } = f.exports;
  assert.equal(validateProjectNameLocally(''), 'empty');
  assert.equal(validateProjectNameLocally('   '), 'empty');
  assert.equal(validateProjectNameLocally('../invalid'), 'invalid-chars');
  assert.equal(validateProjectNameLocally('a/b'), 'invalid-chars');
  assert.equal(validateProjectNameLocally('a\\b'), 'invalid-chars');
  assert.equal(validateProjectNameLocally('bad:name'), 'invalid-chars');
  assert.equal(validateProjectNameLocally('.hidden'), 'leading-dot');
  assert.equal(validateProjectNameLocally('..'), 'leading-dot');
  assert.equal(validateProjectNameLocally('trailing.'), 'trailing-dot');
  assert.equal(validateProjectNameLocally('CON'), 'reserved');
  assert.equal(validateProjectNameLocally('nul.txt'), 'reserved');
  assert.equal(validateProjectNameLocally('com1'), 'reserved');
  assert.equal(validateProjectNameLocally('a'.repeat(121)), 'too-long');
  assert.equal(validateProjectNameLocally('中'.repeat(81)), 'too-long');
  assert.equal(validateProjectNameLocally('my-app'), undefined);
  assert.equal(validateProjectNameLocally("新项目 & ' $()"), undefined);
  assert.equal(validateProjectNameLocally('  trimmed name  '), undefined);

  assert.equal(joinProjectDestination('/projects', 'demo'), '/projects/demo');
  assert.equal(joinProjectDestination('/projects/', 'demo'), '/projects/demo');
  assert.equal(joinProjectDestination('/', 'demo'), '/demo');
  assert.equal(joinProjectDestination('C:\\projects', 'demo'), 'C:\\projects\\demo');
  assert.equal(joinProjectDestination('C:\\projects\\', 'demo'), 'C:\\projects\\demo');
  assert.equal(joinProjectDestination('C:\\', 'demo'), 'C:\\demo');
});

test('untouched form does not show premature errors and switching options stays silent', async t => {
  const f = createDialogFixture(t);
  assert.equal(f.error.textContent, '');
  assert.equal(f.preview.hidden, true);
  assert.equal(f.nameField.classList.contains('is-invalid'), false);
  assert.equal(f.createButton.getAttribute('aria-disabled'), 'true');
  assert.equal(f.modeHint.textContent, 'Use bundled Core and CLI.');

  const fixedRadio = f.root.querySelector('input[name="dependencyMode"][value="fixed"]');
  fixedRadio.checked = true;
  fixedRadio.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  assert.equal(f.modeHint.textContent, 'Save archives in project.');
  assert.equal(f.error.textContent, '');
  assert.equal(f.nameField.classList.contains('is-invalid'), false);

  const botRadio = f.root.querySelector('input[name="projectType"][value="bot"]');
  botRadio.checked = true;
  botRadio.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  assert.equal(f.error.textContent, '');
  assert.equal(f.validateCalls.length, 0);
});

test('local syntax validation is immediate without IPC and highlights the name field', async t => {
  const f = createDialogFixture(t);
  f.setValue(f.nameInput, '../invalid');
  assert.match(f.error.textContent, /path separators/);
  assert.equal(f.nameField.classList.contains('is-invalid'), true);
  assert.equal(f.parentField.classList.contains('is-invalid'), false);
  assert.equal(f.validateCalls.length, 0);

  f.setValue(f.nameInput, '.dot');
  assert.match(f.error.textContent, /start with a dot/);

  f.setValue(f.nameInput, 'dot.');
  assert.match(f.error.textContent, /end with a dot/);

  f.setValue(f.nameInput, 'CON');
  assert.match(f.error.textContent, /reserved system name/);

  f.setValue(f.nameInput, '');
  assert.equal(f.error.textContent, 'Enter a project name.');
  assert.equal(f.nameField.classList.contains('is-invalid'), true);
  assert.equal(f.validateCalls.length, 0);
});

test('valid name caches disk check across template/mode switches and never flashes loading on fast IPC', async t => {
  const f = createDialogFixture(t);
  f.setValue(f.nameInput, 'demo-app');
  assert.equal(f.error.textContent, '');
  assert.equal(f.preview.hidden, false);
  assert.equal(f.preview.textContent, 'Will create in /projects/demo-app');
  await f.wait(220);
  assert.equal(f.validateCalls.length, 1);
  assert.equal(f.error.textContent, '');
  assert.equal(f.error.classList.contains('is-validating'), false);
  assert.notEqual(f.createButton.getAttribute('aria-disabled'), 'true');

  const exampleRadio = f.root.querySelector('input[name="templateId"][value="example-b"]');
  exampleRadio.checked = true;
  exampleRadio.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  assert.equal(f.validateCalls.length, 1, 'Switching template must reuse cached disk check');
  assert.notEqual(f.createButton.getAttribute('aria-disabled'), 'true');
});

test('slow IPC shows muted validating indicator, and backend error codes highlight the right field', async t => {
  let resolveSlow;
  const f = createDialogFixture(t, {
    validate: input => {
      if (input.name === 'slow-app') {
        return new Promise(resolve => { resolveSlow = resolve; });
      }
      if (input.parentDirectory === '/missing') {
        return { error: 'Choose an existing parent folder.', code: 'invalid-parent' };
      }
      return { error: 'The project folder already exists. Choose another name.', code: 'directory-exists' };
    },
  });
  f.setValue(f.nameInput, 'slow-app');
  await f.wait(370);
  assert.equal(f.error.classList.contains('is-validating'), true);
  assert.match(f.error.textContent, /Validating Project/);
  assert.equal(f.preview.hidden, true);
  resolveSlow({});
  await f.wait(20);
  assert.equal(f.error.classList.contains('is-validating'), false);
  assert.equal(f.error.textContent, '');
  assert.equal(f.preview.hidden, false);

  f.setValue(f.nameInput, 'existing');
  await f.wait(220);
  assert.match(f.error.textContent, /already exists/);
  assert.equal(f.nameField.classList.contains('is-invalid'), true);
  assert.equal(f.parentField.classList.contains('is-invalid'), false);
  assert.equal(f.preview.hidden, true);

  f.setValue(f.parentInput, '/missing');
  await f.wait(220);
  assert.match(f.error.textContent, /existing parent folder/);
  assert.equal(f.nameField.classList.contains('is-invalid'), false);
  assert.equal(f.parentField.classList.contains('is-invalid'), true);
});

test('IME composition pauses validation and Enter flushes pending debounce to submit', async t => {
  const f = createDialogFixture(t);
  f.nameInput.dispatchEvent(new f.window.Event('compositionstart', { bubbles: true }));
  f.setValue(f.nameInput, '../ignored-during-ime');
  assert.equal(f.error.textContent, '');
  f.nameInput.value = '快速创建';
  f.nameInput.dispatchEvent(new f.window.Event('compositionend', { bubbles: true }));
  assert.equal(f.error.textContent, '');
  assert.equal(f.validateCalls.length, 0, 'Debounce is still pending right after compositionend');

  f.nameInput.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  const result = await f.resultPromise;
  assert.equal(f.validateCalls.length, 1);
  assert.deepEqual({ ...result }, {
    templateId: 'starter-a',
    name: '快速创建',
    parentDirectory: '/projects',
    dependencyMode: 'studio',
  });
});
