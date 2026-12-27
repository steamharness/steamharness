import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

export const source = new URL('../../upstream/vscode/src/vs/platform/windows/', import.meta.url);
const { text: code } = (
  await build({
    entryPoints: [fileURLToPath(new URL('electron-main/studioTray.ts', source))],
    write: false,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['electron'],
    plugins: [
      {
        name: 'mock-host',
        setup(builder) {
          builder.onResolve({ filter: /\/(platform|network|nls|lifecycle)\.js$/ }, ({ path }) => ({
            path,
            external: true,
          }));
        },
      },
    ],
  })
).outputFiles[0];
export const snapshot = (count, ...items) => ({ count, canMarkRead: count > 0, items });

export function fixture(platform, language, markAll = async () => true, display) {
  const icons = [],
    titles = [],
    tooltips = [];
  const panels = [],
    actions = [],
    errors = [];
  const workArea = display ?? { x: -1440, y: 25, width: 1440, height: 875 };
  const original = {
    toBitmap: () => Buffer.alloc((platform === 'mac' ? 36 : 32) ** 2 * 4),
    setTemplateImage(value) {
      this.isTemplate = value;
    },
  };
  let icon;
  class Tray extends EventEmitter {
    destroyed = false;
    constructor() {
      super();
      icon = this;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
    setImage(image) {
      icons.push(image);
    }
    setTitle(title, options) {
      titles.push(title);
      this.titleOptions = options;
    }
    setToolTip(tip) {
      tooltips.push(tip);
    }
    setContextMenu(menu) {
      this.menu = menu;
    }
    popUpContextMenu(menu) {
      this.menu = menu;
    }
  }
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        setWindowOpenHandler: () => {},
        send: (_channel, data) => {
          this.state = data;
        },
        ipc: {
          handle: (channel, handler) => {
            if (channel.endsWith(':open')) this.open = handler;
            else if (channel.endsWith(':center')) this.center = handler;
            else if (channel.endsWith(':readAll')) this.mark = handler;
            else throw new Error('Unexpected tray channel: ' + channel);
          },
        },
      });
      panels.push(this);
    }
    loadURL(url) {
      // The installed workbench rejects all file:// navigations on the default session.
      if (!url.startsWith('vscode-file://vscode-app/'))
        return Promise.reject(new Error('Blocked local file navigation'));
      this.webContents.mainFrame.url = new URL(url).href;
      return Promise.resolve();
    }
    setBounds(bounds) {
      this.bounds = bounds;
    }
    isVisible() {
      return !!this.visible && !this.destroyed;
    }
    isDestroyed() {
      return !!this.destroyed;
    }
    show() {
      this.visible = true;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const modules = {
    electron: {
      Tray,
      BrowserWindow,
      screen: { getCursorScreenPoint: () => ({ x: -20, y: 900 }), getDisplayNearestPoint: () => ({ workArea }) },
      nativeImage: {
        createFromBuffer: () => original,
        createFromBitmap: (pixels, options) => ({ pixels, options, setTemplateImage: original.setTemplateImage }),
      },
      Menu: { buildFromTemplate: (items) => items },
    },
    'platform.js': { isLinux: platform === 'linux', isWindows: platform === 'win', isMacintosh: platform === 'mac' },
    'nls.js': { getNLSLanguage: () => language },
    'network.js': {
      FileAccess: {
        asFileUri: (file) => ({ fsPath: path.join(path.parse(process.cwd()).root, 'Studio Dev', file) }),
        asBrowserUri: (file) => new URL(file, 'vscode-file://vscode-app/Studio%20Dev/'),
      },
    },
    'lifecycle.js': { toDisposable: (dispose) => ({ dispose }) },
  };
  const module = { exports: {} };
  runInNewContext(code, { module, Buffer, require: (filename) => modules[path.basename(filename)] });
  const tray = module.exports.createStudioTray(
    () => actions.push('launchpad'),
    () => actions.push('quit'),
    markAll,
    async (id) => {
      actions.push(id === undefined ? 'center' : ['open', id]);
      return true;
    },
    () => actions.push('clear-read'),
    (error) => {
      errors.push(error);
    },
  );
  return { tray, icon, panels, actions, icons, titles, tooltips, original, errors };
}
