import { read } from 'mat-for-js';
import { serve } from '../worker';
import { readSlx } from './slx';

export interface Variable { name: string; rows: number; columns: number; values: unknown[]; numeric: boolean }

export function readMat(bytes: Uint8Array): Variable[] {
  if (bytes.byteLength > 32 * 1024 * 1024) throw new RangeError();
  const variables = Object.entries(read(bytes.slice().buffer).data);
  if (variables.length > 2048) throw new RangeError();
  let remaining = 4_000_000;
  return variables.map(([name, value]) => {
    const values = Array.isArray(value) ? value : [value];
    const rows = values.length, columns = Array.isArray(values[0]) ? values[0].length : 1;
    remaining -= rows * columns;
    if (remaining < 0) throw new RangeError();
    const numeric = values.every(entry => Array.isArray(entry) ? entry.every(v => typeof v === 'number') : typeof entry === 'number');
    return { name, rows, columns, values, numeric };
  });
}
serve((bytes, format) => format === 'SLX' ? readSlx(bytes) : readMat(bytes));
