import { unzipSync } from 'fflate';

// A draft cover is a small, inert excerpt. Never render document HTML, external links or formulas.
const xmlLimit = 1024 * 1024;
const parts: Record<string, string[]> = {
  docx: ['word/document.xml'], pptx: ['ppt/slides/slide1.xml'], xlsx: ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml'],
};

function officeParts(bytes: Uint8Array, format: string) {
  const wanted = new Set(parts[format]);
  const archive = unzipSync(bytes, { filter: entry => wanted.delete(entry.name) && entry.originalSize <= xmlLimit });
  return parts[format].map(name => {
    const data = archive[name];
    if (!data?.length || data.length > xmlLimit) return;
    const text = new TextDecoder().decode(data);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) return;
    const xml = new DOMParser().parseFromString(text, 'application/xml');
    if (!xml.querySelector('parsererror')) return xml;
  });
}

function elements(root: Document | Element, name: string, limit: number) {
  const list = root.getElementsByTagNameNS('*', name);
  return Array.from({ length: Math.min(limit, list.length) }, (_, i) => list[i]);
}

function sheetRows(sheet: Document, strings?: Document): string[][] {
  const shared = strings?.getElementsByTagNameNS('*', 'si');
  return elements(sheet, 'row', 10).map(row => {
    const cells: string[] = [];
    for (const cell of elements(row, 'c', 5)) {
      const ref = cell.getAttribute('r');
      const index = ref ? ref.charCodeAt(0) - 65 : cells.length;
      if (index < 0 || index >= 5 || ref && !/^[A-E]\d+$/.test(ref)) continue;
      const raw = elements(cell, 'v', 1)[0]?.textContent ?? '';
      const value = cell.getAttribute('t') === 's' ? shared?.[Number(raw)]?.textContent
        : cell.getAttribute('t') === 'inlineStr' ? elements(cell, 'is', 1)[0]?.textContent : raw;
      cells[index] = value?.slice(0, 80) ?? '';
    }
    return cells;
  });
}

export const draftDocument = /\.(?:md|mdx|txt|csv|tsv|docx|pptx|xlsx)$/i;

export function documentCover(name: string, bytes: Uint8Array): HTMLElement | undefined {
  const format = name.split('.').at(-1)!.toLowerCase();
  const paper = document.createElement('span'); paper.className = 'draft-sheet'; paper.dataset.format = format;
  let lines: string[] = [], rows: string[][] | undefined;
  if (Object.hasOwn(parts, format)) {
    const [page, strings] = officeParts(bytes, format);
    if (!page) return;
    if (format === 'xlsx') rows = sheetRows(page, strings);
    else lines = elements(page, 'p', 24).map(p => elements(p, 't', 32).map(t => t.textContent).join('').trim()).filter(Boolean);
  } else {
    const text = new TextDecoder().decode(bytes.subarray(0, 8192));
    if (text.includes('\0')) return;
    lines = text.trim().split(/\r?\n/, 24);
    if (format === 'csv' || format === 'tsv') rows = lines.slice(0, 10).map(line => line.split(format === 'csv' ? ',' : '\t', 5));
  }
  if (rows) {
    const table = document.createElement('table');
    const columns = Math.max(...rows.map(row => row.length));
    for (const values of rows) {
      const row = table.insertRow();
      for (let i = 0; i < columns; i++) row.insertCell().textContent = values[i] ?? '';
    }
    paper.append(table);
  } else {
    for (const [i, line] of lines.entries()) {
      const heading = /^#{1,6}\s+/.test(line) || i === 0 && (format === 'pptx' || format === 'docx');
      const el = document.createElement(heading ? 'strong' : 'span');
      el.textContent = line.replace(/^#{1,6}\s+/, '').slice(0, 250) + (heading ? '' : '\n'); paper.append(el);
    }
  }
  return paper.textContent?.trim() ? paper : undefined;
}
