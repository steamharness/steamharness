import katex from 'katex';
import { Marked, type Renderer, type Tokens } from 'marked';

const displayBreak = /\n {0,3}(?:\\\[|\$\$)/;

function formula(source: string, block: boolean) {
  const open = block ? /^ {0,3}(\\\[|\$\$)/.exec(source) : /^(\\\(|\\\[|\$\$|\$(?!\s))/.exec(source);
  if (!open) return;
  const delimiter = open[1], display = delimiter === '\\[' || delimiter === '$$';
  const close = delimiter === '\\[' ? '\\]' : delimiter === '\\(' ? '\\)' : delimiter;
  const start = open[0].length;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '\n' && (!display || /^\n[ \t]*\n/.test(source.slice(i)))) break;
    if (delimiter === '$' && source[i] === '`') return;
    if (delimiter[0] === '\\' && source.startsWith(delimiter, i)) break;
    if (source.startsWith(close, i)) {
      // A closing dollar cannot follow whitespace or introduce another price.
      if (delimiter === '$' && (/\s/.test(source[i - 1]) || /[\d$]/.test(source[i + 1] ?? ''))) return;
      const text = source.slice(start, i).trim();
      if (!text) return;
      return { type: 'math', raw: source.slice(0, i + close.length), text, display };
    }
    if (source[i] === '\\') i++;
  }
  // Keep the unfinished last block literal while the Bot is streaming it.
  if (block && /^[ \t]*\n/.test(source.slice(start))) {
    const raw = source.split(/\n[ \t]*\n/, 1)[0];
    return { type: 'math', raw, display };
  }
}

/** Only expand placeholders created by this parse, after sanitizing the Markdown. */
export function markdownMath(renderer: Renderer, prefix: string, restore: (value: string) => string) {
  const formulas = new Map<string, Tokens.Generic>();
  const placeholder = (token: Tokens.Generic) => {
    const key = `${prefix}MATH${formulas.size}`;
    formulas.set(key, token);
    return `<code data-md-math="${key}"></code>`;
  };
  const code = renderer.code.bind(renderer);
  renderer.code = token => token.lang === 'math' ? placeholder({ ...token, display: true }) : code(token);
  const parser = new Marked({
    tokenizer: {
      // Marked checks Setext headings before it checks paragraph interrupts.
      lheading(source) {
        if (displayBreak.test(this.rules.block.lheading.exec(source)?.[0] ?? '')) return;
        return false;
      },
    },
    extensions: [{
      name: 'math', level: 'block', start: source => source.search(displayBreak),
      tokenizer: source => formula(source, true), renderer: placeholder,
    }, {
      name: 'math', level: 'inline', start: source => source.indexOf('$'),
      tokenizer(source) { if (!this.lexer.state.inRawBlock) return formula(source, false); },
    }],
  });
  function render(fragment: DocumentFragment) {
    if (!formulas.size) return;
    for (const marker of fragment.querySelectorAll<HTMLElement>('code[data-md-math]')) {
      const token = formulas.get(marker.dataset.mdMath!);
      if (!token) continue;
      const holder = document.createElement('span');
      if (token.text && token.text.length <= 16_384) {
        try {
          katex.render(restore(token.text), holder, {
            displayMode: token.display, trust: false, maxExpand: 1000, maxSize: 20, strict: 'ignore',
          });
          marker.replaceWith(...holder.childNodes);
          continue;
        } catch { /* Keep malformed TeX readable without interpreting it as HTML. */ }
      }
      holder.className = token.display ? 'math-source math-block' : 'math-source';
      holder.textContent = restore(token.raw);
      marker.replaceWith(holder);
    }
  }
  return { parser, render };
}
