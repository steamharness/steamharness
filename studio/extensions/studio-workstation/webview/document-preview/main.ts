import type { DocumentPreviewKind } from '../../src/document-preview-types';
import { startPreview } from './preview';

startPreview<DocumentPreviewKind>({
  pdf: () => import('./pdf'), docx: () => import('./docx'), pptx: () => import('./pptx'),
  xlsx: () => import('./spreadsheet'), image: () => import('./image'),
});
