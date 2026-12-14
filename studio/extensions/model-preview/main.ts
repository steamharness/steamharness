import { startPreview } from '../studio-workstation/webview/document-preview/preview';
import { renderModel } from './model';
import './style.css';

const load = async () => ({ default: renderModel });
startPreview({ glb: load, stl: load });
