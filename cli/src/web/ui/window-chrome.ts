import './window-chrome.css';
import { ProjectWindowDragRegions } from './window-drag';

interface WindowChrome { active: boolean; height: number; left: number; right: number; railHeight?: number; footerHeight?: number; toolsOnly?: boolean }

/** Reserve space for native controls without duplicating them inside the project iframe. */
export class ProjectWindowChrome {
  private readonly slot = document.createElement('div');
  private readonly footerSlot = document.createElement('div');
  private readonly narrow = matchMedia('(max-width: 680px)');
  private readonly observer: MutationObserver;
  private readonly app = document.querySelector<HTMLElement>('#app')!;
  private readonly root = document.documentElement;
  private active = false;
  private toolsOnly = false;
  private railHeight = 0;
  private footerHeight = 0;
  private readonly drag: ProjectWindowDragRegions | undefined;

  constructor(send?: ConstructorParameters<typeof ProjectWindowDragRegions>[1]) {
    this.slot.className = 'studio-window-controls-slot';
    this.slot.setAttribute('aria-hidden', 'true');
    this.footerSlot.className = 'studio-window-footer-slot';
    this.footerSlot.setAttribute('aria-hidden', 'true');
    this.observer = new MutationObserver(() => this.layout());
    this.observer.observe(this.app, { attributes: true, attributeFilter: ['class'] });
    this.narrow.addEventListener('change', this.layout);
    if (send) { this.drag = new ProjectWindowDragRegions(this.app, send); }
  }

  update(value: WindowChrome): void {
    // Only finite host measurements may become CSS lengths.
    if (!value || typeof value.active !== 'boolean' || ![value.height, value.left, value.right].every(n => Number.isFinite(n) && n >= 0 && n <= 1000)) { return; }
    this.active = value.active;
    this.toolsOnly = value.toolsOnly === true;
    const fullChrome = this.active && !this.toolsOnly;
    const toolbarInset = this.active && this.toolsOnly && value.right > 0;
    this.railHeight = fullChrome && value.railHeight && Number.isFinite(value.railHeight)
      && value.railHeight > value.height && value.railHeight <= 192 ? value.railHeight : 0;
    this.footerHeight = fullChrome && value.footerHeight && Number.isFinite(value.footerHeight)
      && value.footerHeight > 0 && value.footerHeight <= 96 ? value.footerHeight : 0;
    this.app.toggleAttribute('data-studio-toolbar-inset', toolbarInset);
    this.app.toggleAttribute('data-studio-window-chrome', fullChrome);
    // Dialogs live under body, outside #app, and need the same native safe area.
    this.root.toggleAttribute('data-studio-window-chrome', fullChrome);
    this.root.style.setProperty('--studio-window-chrome-height', `${value.height}px`);
    this.root.style.setProperty('--studio-window-chrome-left', `${fullChrome ? value.left : 0}px`);
    this.root.style.setProperty('--studio-window-chrome-right', `${this.active ? value.right : 0}px`);
    if (this.railHeight) this.root.style.setProperty('--studio-window-rail-height', `${this.railHeight}px`);
    else this.root.style.removeProperty('--studio-window-rail-height');
    if (this.footerHeight) this.root.style.setProperty('--studio-window-footer-height', `${this.footerHeight}px`);
    else this.root.style.removeProperty('--studio-window-footer-height');
    this.layout();
  }

  private readonly layout = (): void => {
    if (!this.active || this.toolsOnly) { this.drag?.update(false); this.slot.remove(); this.footerSlot.remove(); return; }
    const menu = !this.narrow.matches && this.app.classList.contains('menu-open') ? this.app.querySelector('#project-menu') : null;
    const parent = menu ?? this.app.querySelector('.toolbar > .project-title');
    if (parent && this.slot.parentElement !== parent) { parent.prepend(this.slot); }
    if (menu && this.footerHeight) {
      if (this.footerSlot.parentElement !== menu || menu.lastElementChild !== this.footerSlot) { menu.append(this.footerSlot); }
    } else {
      this.footerSlot.remove();
    }
    this.drag?.update(true, menu ?? undefined);
  };

  dispose(): void {
    this.drag?.dispose();
    this.observer.disconnect(); this.narrow.removeEventListener('change', this.layout); this.slot.remove(); this.footerSlot.remove();
    this.app.removeAttribute('data-studio-toolbar-inset');
    this.app.removeAttribute('data-studio-window-chrome');
    this.root.removeAttribute('data-studio-window-chrome');
    this.root.style.removeProperty('--studio-window-rail-height');
    this.root.style.removeProperty('--studio-window-footer-height');
    for (const edge of ['height', 'left', 'right']) { this.root.style.removeProperty(`--studio-window-chrome-${edge}`); }
  }
}
