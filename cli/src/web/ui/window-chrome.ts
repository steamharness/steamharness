import './window-chrome.css';
import { ProjectWindowDragRegions } from './window-drag';

interface WindowChrome { active: boolean; height: number; left: number; right: number; railHeight?: number }

/** Reserve space for native controls without duplicating them inside the project iframe. */
export class ProjectWindowChrome {
  private readonly slot = document.createElement('div');
  private readonly narrow = matchMedia('(max-width: 680px)');
  private readonly observer: MutationObserver;
  private readonly app = document.querySelector<HTMLElement>('#app')!;
  private readonly root = document.documentElement;
  private active = false;
  private railHeight = 0;
  private readonly drag: ProjectWindowDragRegions | undefined;

  constructor(send?: ConstructorParameters<typeof ProjectWindowDragRegions>[1]) {
    this.slot.className = 'studio-window-controls-slot';
    this.slot.setAttribute('aria-hidden', 'true');
    this.observer = new MutationObserver(() => this.layout());
    this.observer.observe(this.app, { attributes: true, attributeFilter: ['class'] });
    this.narrow.addEventListener('change', this.layout);
    if (send) { this.drag = new ProjectWindowDragRegions(this.app, send); }
  }

  update(value: WindowChrome): void {
    // Only finite host measurements may become CSS lengths.
    if (!value || typeof value.active !== 'boolean' || ![value.height, value.left, value.right].every(n => Number.isFinite(n) && n >= 0 && n <= 1000)) { return; }
    this.active = value.active;
    this.railHeight = this.active && value.railHeight && Number.isFinite(value.railHeight)
      && value.railHeight > value.height && value.railHeight <= 192 ? value.railHeight : 0;
    this.app.toggleAttribute('data-studio-window-chrome', this.active);
    // Dialogs live under body, outside #app, and need the same native safe area.
    this.root.toggleAttribute('data-studio-window-chrome', this.active);
    this.root.style.setProperty('--studio-window-chrome-height', `${value.height}px`);
    this.root.style.setProperty('--studio-window-chrome-left', `${value.left}px`);
    this.root.style.setProperty('--studio-window-chrome-right', `${value.right}px`);
    if (this.railHeight) this.root.style.setProperty('--studio-window-rail-height', `${this.railHeight}px`);
    else this.root.style.removeProperty('--studio-window-rail-height');
    this.layout();
  }

  private readonly layout = (): void => {
    if (!this.active) { this.drag?.update(false); this.slot.remove(); return; }
    const menu = !this.narrow.matches && this.app.classList.contains('menu-open') ? this.app.querySelector('#project-menu') : null;
    const parent = menu ?? this.app.querySelector('.toolbar > .project-title');
    if (parent && this.slot.parentElement !== parent) { parent.prepend(this.slot); }
    this.drag?.update(true, this.railHeight && menu ? menu : undefined);
  };

  dispose(): void {
    this.drag?.dispose();
    this.observer.disconnect(); this.narrow.removeEventListener('change', this.layout); this.slot.remove();
    this.app.removeAttribute('data-studio-window-chrome');
    this.root.removeAttribute('data-studio-window-chrome');
    this.root.style.removeProperty('--studio-window-rail-height');
    for (const edge of ['height', 'left', 'right']) { this.root.style.removeProperty(`--studio-window-chrome-${edge}`); }
  }
}
