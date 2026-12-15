import { DOMParser, type Element } from '@xmldom/xmldom';
import { Unzip, UnzipInflate } from 'fflate';

export type Point = [number, number];
export interface Block {
  id: string; name: string; type: string; bounds: number[]; rotation: number; mirror: boolean;
  ports: number[]; parameters: Record<string, string>; child?: number;
}
export interface Wire { points: Point[]; signal: boolean; junction: boolean }
interface Note { bounds: number[]; text: string; area: boolean }
export interface System { name: string; blocks: Block[]; wires: Wire[]; lines: number; notes: Note[] }

// Only inflate diagram XML. Embedded scripts, resources and external relationships are never loaded.
function diagrams(bytes: Uint8Array) {
  const files = new Map<string, string>();
  let remaining = 24 * 1024 * 1024, entries = 0;
  const unzip = new Unzip(file => {
    if (++entries > 8192) throw new RangeError();
    if (!/^simulink\/(?:blockdiagram|systems\/system_[\w-]+)\.xml$/.test(file.name)) return;
    if (files.has(file.name)) throw new Error('Duplicate diagram');
    if (files.size >= 512 || (file.originalSize ?? 0) > remaining) throw new RangeError();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    file.ondata = (error, data, final) => {
      if (error) throw error;
      remaining -= data.length;
      if (remaining < 0) throw new RangeError();
      text += decoder.decode(data, { stream: !final });
      if (final) files.set(file.name, text);
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 4096) unzip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length);
  return files;
}

function xml(source: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('Unsupported XML');
  if (source.split('<', 130001).length > 130000) throw new RangeError();
  const root = new DOMParser({ onError() { throw new Error('Invalid XML'); } }).parseFromString(source, 'application/xml').documentElement;
  if (!root) throw new Error('Missing root');
  return root;
}

const children = (node: Element, name: string) => Array.from(node.children).filter(child => child.localName === name);
function properties(node: Element): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  for (const prop of children(node, 'P')) {
    const key = prop.getAttribute('Name');
    if (key && prop.childNodes.length === 1) values[key] = prop.textContent?.trim().slice(0, 8192) ?? '';
  }
  return values;
}

function numbers(raw = ''): number[] {
  const values = raw.replace(/[\[\]]/g, '').trim().split(/[,;\s]+/).filter(Boolean).map(Number);
  if (values.some(n => !Number.isFinite(n) || Math.abs(n) > 1_000_000)) throw new Error('Invalid coordinates');
  return values;
}

function port(blocks: Map<string, Block>, ref = ''): Point | undefined {
  const match = /^([^#]+)#(in|out|lconn|rconn|enable|trigger):(\d+)$/i.exec(ref);
  const block = match && blocks.get(match[1]);
  if (!match || !block) return;
  const [, , kind, number] = match;
  const [x, y, right, bottom] = block.bounds;
  const index = ['in', 'out', 'enable', 'trigger', '', 'lconn', 'rconn'].indexOf(kind.toLowerCase());
  const count = Math.max(1, block.ports[index] || 1, Number(number));
  const offset = Math.max(0, (Number(number) - 0.5) / count);
  let u = index === 0 || index === 5 ? 0 : 1, v = offset;
  if (index === 2 || index === 3) { u = 0.5; v = 0; }
  if (block.mirror) u = 1 - u;
  for (let i = 0; i < block.rotation; i += 90) [u, v] = [1 - v, u];
  return [x + (right - x) * u, y + (bottom - y) * v];
}

function wires(lines: Element[], blocks: Map<string, Block>) {
  const result: Wire[] = [];
  let remaining = 100_000;
  function visit(node: Element, physical: boolean, parent?: Point, depth = 0) {
    if (depth > 80 || --remaining < 0) throw new RangeError();
    const props = properties(node);
    const source = port(blocks, props.Src), target = port(blocks, props.Dst);
    const offsets = numbers(props.Points);
    const connect = node.getAttribute('ConnectType') ?? '';
    // A reversed physical branch can start at an absolute junction, not at a named port.
    const absolute = physical && !source && (!parent || connect.endsWith('_DEST')) && offsets.length >= 2;
    const start: Point | undefined = absolute ? [offsets[0], offsets[1]] : source ?? parent;
    if (!start) return;
    const points = [start];
    for (let i = absolute ? 2 : 0; i + 1 < offsets.length; i += 2) {
      if (--remaining < 0) throw new RangeError();
      const [x, y] = points.at(-1)!;
      points.push([x + offsets[i], y + offsets[i + 1]]);
    }
    // Physical connections may have a new source on a branch, running back to its parent junction.
    const end = target ?? ((source || absolute) && parent);
    const branches = children(node, 'Branch');
    const junction = points.at(-1)!;
    if (end) {
      if (junction[0] !== end[0] && junction[1] !== end[1]) {
        const previous = points.at(-2);
        points.push(previous && previous[1] === junction[1] ? [junction[0], end[1]] : [end[0], junction[1]]);
      }
      points.push(end);
    }
    if (points.length > 1) result.push({ points, signal: !physical && !!target, junction: branches.length > 1 && !end });
    for (const branch of branches) {
      const fromStart = physical && branch.getAttribute('ConnectType')?.startsWith('SRC_');
      visit(branch, physical, fromStart ? start : junction, depth + 1);
    }
  }
  for (const line of lines) visit(line, line.getAttribute('LineType') === 'Connection');
  return result;
}

export function readSlx(bytes: Uint8Array): System[] {
  const files = diagrams(bytes);
  const pages: System[] = [];
  const seen = new Set<string>();
  let remaining = 10000;
  function system(node: Element, name: string, depth: number): number | undefined {
    if (depth > 48 || pages.length >= 512) throw new RangeError();
    const ref = node.getAttribute('Ref');
    if (ref) {
      const source = files.get(`simulink/systems/${ref}.xml`);
      if (!source || seen.has(ref)) return;
      seen.add(ref);
      node = xml(source);
    }
    if (node.localName !== 'System') return;
    const blocks = new Map<string, Block>();
    const lines = children(node, 'Line');
    const page: System = { name, blocks: [], wires: [], lines: lines.length, notes: [] };
    const index = pages.push(page) - 1;
    for (const annotation of children(node, 'Annotation')) {
      if (--remaining < 0) throw new RangeError();
      const props = properties(annotation), bounds = numbers(props.Position);
      if (bounds.length !== 4 || bounds[2] <= bounds[0] || bounds[3] <= bounds[1]) continue;
      // Keep text only: never insert rich annotation markup into the Webview.
      const raw = props.Name ?? '';
      const body = raw.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1];
      const text = (body ? body.replace(/<[^>]*>/g, '') : raw).trim().replace(/\s+/g, ' ').slice(0, 240);
      page.notes.push({ text, bounds, area: props.AnnotationType === 'area_annotation' });
    }
    for (const item of children(node, 'Block')) {
      if (--remaining < 0) throw new RangeError();
      const id = item.getAttribute('SID'), type = item.getAttribute('BlockType') ?? '';
      const p = properties(item), bounds = numbers(p.Position);
      if (!id || bounds.length !== 4 || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) continue;
      const title = (item.getAttribute('Name') || type).trim().replace(/\s+/g, ' ').slice(0, 240);
      const instance = children(item, 'InstanceData')[0];
      const parameters = instance ? { ...properties(instance), ...p } : p;
      const block: Block = { id, type, name: title, bounds, parameters, ports: numbers(p.Ports ?? p.PortCounts),
        rotation: ((Number(p.BlockRotation || 0) % 360) + 360) % 360, mirror: p.BlockMirror === 'on' };
      const nested = children(item, 'System')[0];
      if (nested) block.child = system(nested, name ? `${name} / ${title}` : title, depth + 1);
      blocks.set(id, block);
    }
    page.blocks = [...blocks.values()];
    page.wires = wires(lines, blocks);
    return index;
  }
  const diagram = files.get('simulink/blockdiagram.xml');
  if (!diagram) throw new Error('Missing block diagram');
  const root = xml(diagram).getElementsByTagName('System').item(0);
  if (root) system(root, '', 0);
  else if (files.has('simulink/systems/system_root.xml')) system(xml(files.get('simulink/systems/system_root.xml')!), '', 0);
  if (!pages.length) throw new Error('Missing system');
  return pages;
}
