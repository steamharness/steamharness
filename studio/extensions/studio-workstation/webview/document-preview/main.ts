import type { DocumentPreviewKind } from '../../src/document-preview-types';
import { startPreview } from './preview';
import 'katex/dist/katex.min.css';

startPreview<DocumentPreviewKind>({
  pdf: () => import('./pdf'), docx: () => import('./docx'), pptx: () => import('./pptx'),
  xlsx: () => import('./spreadsheet'), latex: () => import('./latex'), image: () => import('./image'),
});
