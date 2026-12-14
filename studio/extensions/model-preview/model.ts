import { Box3, BufferGeometry, DirectionalLight, DoubleSide, EdgesGeometry, HemisphereLight, InstancedMesh, LineBasicMaterial, LineSegments, LoadingManager, Material, Matrix4, Mesh,
  MeshStandardMaterial, Object3D, OrthographicCamera, Scene, Texture, Vector3, WebGLRenderer } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SVGRenderer } from 'three/addons/renderers/SVGRenderer.js';
import { t } from '../studio-workstation/webview/localization';
import { button, element, type PreviewRenderer } from '../studio-workstation/webview/document-preview/view';
import { modelKind, validateModel } from './format';

async function parse(bytes: Uint8Array, name: string): Promise<Object3D> {
  const kind = modelKind(name);
  if (!kind) throw new Error(t('Invalid or unsupported 3D model.'));
  validateModel(bytes, kind);
  const buffer = bytes.slice().buffer;
  if (kind === 'stl') {
    const geometry = new STLLoader().parse(buffer);
    geometry.computeVertexNormals();
    return new Mesh(geometry, new MeshStandardMaterial({ color: 0x348982, roughness: 0.55, side: DoubleSide }));
  }
  const manager = new LoadingManager();
  manager.setURLModifier(url => {
    if (!url.startsWith('blob:') && !url.startsWith('data:')) throw new Error(t('Only GLB files with embedded resources are supported.'));
    return url;
  });
  return (await new GLTFLoader(manager).parseAsync(buffer, '')).scene;
}

export const renderModel: PreviewRenderer = async (bytes, _context, signal, name) => {
  const root = await parse(bytes, name).catch(error => {
    if (error instanceof SyntaxError || error instanceof RangeError) throw new Error(t('Invalid or unsupported 3D model.'));
    throw error;
  });
  const geometries = new Set<BufferGeometry>(), materials = new Set<Material>(), textures = new Set<Texture>();
  let triangles = 0;
  root.traverse(node => {
    if (!(node instanceof Mesh)) return;
    geometries.add(node.geometry);
    triangles += (node.geometry.index ?? node.geometry.getAttribute('position')).count / 3 * (node instanceof InstancedMesh ? node.count : 1);
    for (const material of [node.material].flat()) {
      materials.add(material);
      for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    }
  });
  const view = element('div', 'model-view'), tools = element('div', 'model-tools');
  let renderer: WebGLRenderer | SVGRenderer | undefined;
  let controls: OrbitControls | undefined, observer: ResizeObserver | undefined, frame = 0;
  const dispose = () => {
    observer?.disconnect(); controls?.dispose(); cancelAnimationFrame(frame);
    for (const texture of textures) { texture.dispose(); if (texture.image instanceof ImageBitmap) texture.image.close(); }
    for (const material of materials) material.dispose();
    for (const geometry of geometries) geometry.dispose();
    if (renderer instanceof WebGLRenderer) { renderer.dispose(); renderer.forceContextLoss(); }
  };
  try {
    signal.throwIfAborted();
    const bounds = new Box3().setFromObject(root, true), size = bounds.getSize(new Vector3()), extent = size.length();
    if (!triangles || !Number.isFinite(extent) || !extent) throw new Error(t('Invalid or unsupported 3D model.'));
    // Normalize the world, not the camera's clipping planes: STL units are unspecified, GLB uses metres.
    const scene = new Scene(), pivot = new Object3D();
    pivot.add(root); pivot.position.copy(bounds.getCenter(new Vector3())).negate().divideScalar(extent);
    pivot.scale.setScalar(1 / extent); scene.add(pivot, new HemisphereLight(0xffffff, 0xc3d2db, 1.84));
    for (const [x, y, z, intensity] of [[-3, 5, 6, 2.05], [5, 3, -2, 1.28], [3, 1, 5, 0.56]]) {
      const light = new DirectionalLight(0xffffff, intensity); light.position.set(x, y, z); scene.add(light);
    }
    const canvas = element('canvas');
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true });
    if (gl) {
      renderer = new WebGLRenderer({ canvas, context: gl, alpha: true });
      renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    } else {
      if (triangles > 80_000) throw new Error(t('The model is too complex to preview.'));
      // SVG has no depth buffer. Show edges instead of painting overlapping faces out of order.
      const outline = new LineBasicMaterial({ color: 0x197f8a });
      materials.add(outline);
      pivot.updateMatrixWorld(true);
      root.traverseVisible(node => {
        if (!(node instanceof Mesh)) return;
        const edges = new EdgesGeometry(node.geometry, 20);
        geometries.add(edges);
        const count = node instanceof InstancedMesh ? node.count : 1;
        for (let i = 0; i < count; ++i) {
          const lines = new LineSegments(edges, outline), transform = new Matrix4();
          if (node instanceof InstancedMesh) node.getMatrixAt(i, transform);
          lines.applyMatrix4(transform.premultiply(node.matrixWorld)); scene.add(lines);
        }
      });
      pivot.visible = false;
      renderer = new SVGRenderer();
      tools.append(element('span', 'preview-format', t('Outline (WebGL unavailable)')));
    }
    const surface = renderer.domElement;
    surface.setAttribute('aria-label', name); view.append(surface);
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
    camera.position.set(1, 0.7, 2); camera.lookAt(0, 0, 0);
    controls = new OrbitControls(camera, surface);
    controls.minZoom = 0.25; controls.maxZoom = 12; controls.enablePan = false;
    const orbit = controls;
    const draw = () => {
      frame = 0;
      const width = view.clientWidth, height = view.clientHeight;
      if (!width || !height || !renderer) return;
      const aspect = width / height, half = 0.56 * Math.max(1, 1 / aspect);
      camera.left = -half * aspect; camera.right = half * aspect; camera.top = half; camera.bottom = -half;
      camera.updateProjectionMatrix(); renderer.render(scene, camera);
    };
    const redraw = () => { if (!frame) frame = requestAnimationFrame(draw); };
    const resize = () => {
      if (!view.clientWidth || !view.clientHeight) return;
      renderer?.setSize(view.clientWidth, view.clientHeight, false); redraw();
    };
    const zoom = (factor: number) => {
      camera.zoom = Math.max(orbit.minZoom, Math.min(orbit.maxZoom, camera.zoom * factor)); redraw();
    };
    const wire = button('symbol-class', t('Wireframe'), () => {
      const enabled = wire.ariaPressed !== 'true'; wire.ariaPressed = String(enabled);
      for (const material of materials) if ('wireframe' in material) material.wireframe = enabled;
      redraw();
    });
    wire.ariaPressed = 'false';
    wire.hidden = !gl;
    tools.append(button('zoom-out', t('Zoom out'), () => zoom(0.8)), button('zoom-in', t('Zoom in'), () => zoom(1.25)),
      button('discard', t('Reset view'), () => { orbit.reset(); redraw(); }), wire);
    orbit.addEventListener('change', redraw);
    canvas.addEventListener('webglcontextrestored', redraw);
    return { element: view, tools, dispose, activate() {
      observer = new ResizeObserver(resize); observer.observe(view); resize();
    } };
  } catch (error) { dispose(); throw error; }
};
