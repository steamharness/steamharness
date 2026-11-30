import { describe, expect, it } from 'vitest';
import { modelBrand, modelIconClass } from '../index';

describe('model icons', () => {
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
