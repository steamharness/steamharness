import type { Attachment } from '../workflow-types';

export const photoName = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

export function attachmentImageUrl(file: Attachment): string | undefined {
  return (file.kind === 'image' && file.mimeType.startsWith('image/') || photoName.test(file.name)) ? file.previewUrl : undefined;
}

/** Inputs used to resolve links and media in an output view. */
export function attachmentSignature(files: Attachment[]): string {
  return JSON.stringify(files.map(file => [file.id, file.previewUrl, file.path, file.url]));
}
