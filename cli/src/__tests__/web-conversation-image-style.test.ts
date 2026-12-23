import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps reply images borderless until they receive keyboard focus', () => {
  const css = readFileSync(new URL('../web/ui/style.css', import.meta.url), 'utf8');
  expect(css).toMatch(/\.message-output img\.preview-image \{[^}]*border-radius: 8px;[^}]*vertical-align: middle;[^}]*\}/);
  expect(css).not.toMatch(/\.message-output img\.preview-image \{[^}]*outline:/);
  expect(css).not.toMatch(/\.message-output img\.preview-image:hover \{/);
  expect(css).toMatch(/\.message-output img\.preview-image:focus-visible \{[^}]*outline:/);
});
