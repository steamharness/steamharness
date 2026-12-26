/** Keep all the settled digits selectable. De-emphasize only the sub-cent part. */
export function renderBalanceAmount(node: HTMLElement, formatted: string): void {
  if (node.textContent === formatted) return;
  const fraction = /^(.+?\.\d{2})(\d+)$/.exec(formatted);
  if (!fraction) {
    node.textContent = formatted;
    return;
  }
  const tail = document.createElement('span');
  tail.className = 'balance-precision muted';
  tail.textContent = fraction[2];
  node.replaceChildren(fraction[1], tail);
}
