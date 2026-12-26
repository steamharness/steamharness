import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { MODEL_BRANDS, modelBrand, modelIconClass } from '../index';

describe('model icons', () => {
  it('exports a local SVG mask for every recognized brand', () => {
    const { resolve } = createRequire(import.meta.url);
    const css = readFileSync(resolve('@steamharness/model-icons/styles.css'), 'utf8');
    for (const brand of MODEL_BRANDS) {
      const resource = `resources/model-icons/${brand}.svg`;
      const rule = css.match(new RegExp(`\\.model-brand-${brand}\\s*\\{([^}]+)\\}`));
      expect(rule?.[1]).toContain(resource);
      expect(readFileSync(resolve(`@steamharness/model-icons/${resource}`), 'utf8')).toContain('<svg');
    }
  });

  it.each([
    ['deepseek-flash', 'deepseek'],
    ['gpt-5.6-luna', 'openai'],
    ['MiniMax-M3.1-Flash', 'minimax'],
    ['openai/gpt-4o', 'openai'],
    ['claude-sonnet', 'claude'],
    ['glm-4', 'zhipu'],
    ['llama3', 'meta'],
  ])('recognizes %s as %s', (model, brand) => {
    expect(modelBrand(model)).toBe(brand);
    expect(modelIconClass(model)).toBe(`model-brand model-brand-${brand}`);
  });

  it.each(['', 'custom-model-7', 'org/custom-7'])('keeps an unknown model on its fallback icon (%s)', model => {
    expect(modelBrand(model)).toBeUndefined();
    expect(modelIconClass(model)).toBeUndefined();
  });
});
