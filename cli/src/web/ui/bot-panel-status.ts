/** A single quiet state in place of an empty results list. Never render project text as HTML. */
export function botPanelStatus(status: HTMLElement, label: string, glyph: string, state = 'empty') {
  const mark = document.createElement('span'); mark.className = `bot-panel-state-icon codicon codicon-${glyph}`; mark.setAttribute('aria-hidden', 'true');
  status.dataset.state = state; status.replaceChildren(mark, document.createTextNode(label));
}
