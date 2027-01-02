export type DocumentPreviewKind = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'image';
export type HtmlPreviewKind = 'html';
export type BuiltinPreviewKind = DocumentPreviewKind | HtmlPreviewKind;

export const DOCUMENT_PREVIEW_LIMIT = 50 * 1024 * 1024;
export const HTML_PREVIEW_LIMIT = 10 * 1024 * 1024;
export const LATEX_PREVIEW_LIMIT = 200 * 1024;
export const DOCUMENT_PREVIEW_VIEW = 'studio.documentPreview';
export const HTML_PREVIEW_VIEW = 'studio.htmlPreview';
export const LATEX_PREVIEW_EXTENSION = 'steamharness.latex-preview';
export const LATEX_PREVIEW_VIEW = 'steamharness.latexPreview';

const formats: Record<string, DocumentPreviewKind> = {
  pdf: 'pdf', docx: 'docx', pptx: 'pptx', xlsx: 'xlsx',
  png: 'image', jpg: 'image', jpeg: 'image', jfif: 'image', gif: 'image', webp: 'image',
  bmp: 'image', avif: 'image', svg: 'image', ico: 'image', heic: 'image', heif: 'image',
};

export function documentPreviewKind(path: string): DocumentPreviewKind | undefined {
  const extension = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase() ?? '';
  return Object.hasOwn(formats, extension) ? formats[extension] : undefined;
}

export function htmlPreviewKind(path: string): HtmlPreviewKind | undefined {
  return /\.(html|htm)$/i.test(path) ? 'html' : undefined;
}

export function latexPreviewKind(path: string): 'latex' | undefined {
  return /\.(tex|latex)$/i.test(path) ? 'latex' : undefined;
}

export function documentPreviewLimit(viewOrKind: string): number {
  if (viewOrKind === LATEX_PREVIEW_VIEW || viewOrKind === 'latex') return LATEX_PREVIEW_LIMIT;
  if (viewOrKind === HTML_PREVIEW_VIEW || viewOrKind === 'html') return HTML_PREVIEW_LIMIT;
  return DOCUMENT_PREVIEW_LIMIT;
}

export function documentPreviewView(path: string, extensions: { getExtension(id: string): unknown }): string | undefined {
  if (documentPreviewKind(path)) return DOCUMENT_PREVIEW_VIEW;
  if (htmlPreviewKind(path)) return HTML_PREVIEW_VIEW;
  if (latexPreviewKind(path) && extensions.getExtension(LATEX_PREVIEW_EXTENSION)) return LATEX_PREVIEW_VIEW;
  return undefined;
}

export type PreviewMessage<Kind extends string = DocumentPreviewKind> =
  | { type: 'loading'; generation: number }
  | { type: 'document'; generation: number; kind: Kind; name: string; bytes: Uint8Array }
  | { type: 'resource'; generation: number; request: number; bytes?: Uint8Array; error?: string }
  | { type: 'error'; generation: number; error: string };

export function samePreviewBytes(previous: Uint8Array | undefined, next: Uint8Array): boolean {
  return !!previous && previous.length === next.length && next.every((value, index) => value === previous[index]);
}
