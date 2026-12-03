/** jsdom does not implement the native popover methods used by row menus. */
export function installBotPanelPopovers() {
  for (const [method, newState] of [['showPopover', 'open'], ['hidePopover', 'closed']] as const) {
    Object.defineProperty(HTMLElement.prototype, method, { configurable: true, value(this: HTMLElement) {
      this.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState }));
      this.hidden = newState === 'closed';
    } });
  }
}
export function removeBotPanelPopovers() {
  Reflect.deleteProperty(HTMLElement.prototype, 'showPopover'); Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover');
}
