import { expect, it } from 'vitest';
import { describeRunArguments, formatArgumentValue } from '../web/workflow-arguments';

it('preserves raw order, positional, repeated, boolean, empty and negative values without injecting defaults', () => {
  const args = ['report.md', '-q', 'one', '--verbose', '--query', '', '--count', '-3', '--verbose', 'false', '--other=0'];
  const result = describeRunArguments(args, [
    { name: 'file', type: 'positional' }, { name: 'query', type: 'string', flag: '--query', shortFlag: '-q' },
    { name: 'verbose', type: 'boolean', flag: '--verbose' }, { name: 'count', type: 'number', flag: '--count' },
    { name: 'unused', type: 'string', flag: '--unused', defaultValue: 'new default' },
  ]);
  expect(result.args).toEqual(args);
  expect(result.preview).toBe('file=report.md · q=one · --verbose · query="" · count=-3 · verbose=false · other=0');
  expect(result.rows.map(row => row.name)).toEqual(['file', '-q', '--verbose', '--query', '--count', '--verbose', '--other']);
});

it('masks keys, aliases, inline assignments, nested JSON and credentials before building any display text', () => {
  const args = ['top-private', '-k', 'private-key', '--token=secret-token', '--password', 'pwd-value', '--input',
    '[{"name":"first","secret":"nested-credential"},{"header":"Bearer auth-value","meta":"{\\"apiKey\\":\\"json-private\\"}"}]'];
  const original = [...args];
  const result = describeRunArguments(args, [
    { name: 'passphrase', type: 'positional' }, { name: 'apiKey', flag: '--api-key', shortFlag: '-k', type: 'string' },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/top-private|private-key|secret-token|pwd-value|nested-credential|auth-value|json-private/);
  expect(result.args).toContain('--token=[redacted]');
  expect(JSON.parse(result.args.at(-1)!)[0]).toEqual({ name: 'first', secret: '[redacted]' });
  expect(args).toEqual(original);
});

it('identifies file inputs by name and retains the original references in the argument array', () => {
  const args = ['--files', '[{"id":"a","name":"notes.txt"},{"id":"b","name":"draft.pdf"}]'];
  const result = describeRunArguments(args, [{ name: 'files', flag: '--files', type: 'file', multiple: true }]);
  expect(result.preview).toBe('files=notes.txt, draft.pdf');
  expect(result.args).toEqual(args);
});

it('limits only the single-line preview and formats valid structured values without hiding malformed input', () => {
  const value = 'multiple\nlines '.repeat(100);
  const { rows, preview } = describeRunArguments(['--input', value], []);
  expect(preview).toHaveLength(120);
  expect(preview).not.toContain('\n');
  expect(rows[0].value).toBe(value);
  expect(formatArgumentValue('{"limit":0}')).toBe('{\n  "limit": 0\n}');
  expect(formatArgumentValue('{"oops":')).toBe('{"oops":');
});
