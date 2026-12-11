/** Match the model identifier, not a user alias or the API compatibility protocol. */
const brands: ReadonlyArray<readonly [ModelBrand, RegExp]> = [
  ['openai', /(?:^|[/:.])(?:gpt(?:-|$)|chatgpt(?:-|$)|o[134](?:-|$)|codex(?:-|$)|dall-e(?:-|$)|text-embedding(?:-|$))/i],
  ['claude', /(?:^|[/:.])claude(?:-|$)/i],
  ['gemini', /(?:^|[/:.])(?:gemini|gemma)(?:-|$)/i],
  ['deepseek', /(?:^|[/:.])deepseek(?:-|$)/i],
  ['qwen', /(?:^|[/:.])(?:qwen|qwq)(?:\d|-|$)/i],
  ['kimi', /(?:^|[/:.])(?:kimi|moonshot)(?:-|$)/i],
  ['minimax', /(?:^|[/:.])minimax(?:-|$)/i],
  ['doubao', /(?:^|[/:.])(?:doubao|seed)(?:-|$)/i],
  ['grok', /(?:^|[/:.])grok(?:-|$)/i],
  ['mistral', /(?:^|[/:.])(?:mistral|mixtral|codestral|devstral|magistral|ministral|pixtral)(?:-|$)/i],
  ['meta', /(?:^|[/:.])llama(?:\d|-|$)/i],
  ['zhipu', /(?:^|[/:.])(?:glm|chatglm)(?:\d|-|$)/i],
];

export const MODEL_BRANDS = brands.map(([brand]) => brand);
export type ModelBrand = 'openai' | 'claude' | 'gemini' | 'deepseek' | 'qwen' | 'kimi' | 'minimax' | 'doubao' | 'grok' | 'mistral' | 'meta' | 'zhipu';

export function modelBrand(model: string): ModelBrand | undefined {
  return brands.find(([, pattern]) => pattern.test(model))?.[0];
}

export function modelIconClass(model: string): string | undefined {
  const brand = modelBrand(model);
  return brand ? `model-brand model-brand-${brand}` : undefined;
}
