import type { BuiltinPreviewKind } from '../../src/document-preview-types';
import { startPreview } from './preview';

startPreview<BuiltinPreviewKind>({
  pdf: () => import('./pdf'), docx: () => import('./docx'), pptx: () => import('./pptx'),
  xlsx: () => import('./spreadsheet'), image: () => import('./image'), html: () => import('./html'),
});
