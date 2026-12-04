import {
  NeutralToneMapping,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from 'three';
import { sculptPet, type PetModelAction, type PetModelKind } from './pet-model-sculpt.js';

export function openPetStage(canvas: HTMLCanvasElement, kind: PetModelKind, onLost: () => void) {
  const renderer = new WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    powerPreference: 'low-power',
  });
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));

  const scene = new Scene();
  const camera = new OrthographicCamera();
  camera.position.set(0, 2.68, 6.8);
  camera.lookAt(0, 0.94, 0);
  const key = new DirectionalLight('#fff1df', 2.6);
  key.position.set(-3.5, 5.6, 4);
  const rim = new DirectionalLight('#fff2e1', 2.8);
  rim.position.set(3, 3, -4);
  scene.add(key, rim, new HemisphereLight('#fff8f0', '#a0806f', 1.3));

  const plateGeometry = new CylinderGeometry(1.48, 1.42, 0.1, 64);
  const platePaint = new MeshStandardMaterial({
    color: kind === 'rabbit' ? '#b59cb9' : '#aab891',
    roughness: 0.95,
  });
  const plate = new Mesh(plateGeometry, platePaint);
  plate.position.y = -0.052;
  scene.add(plate);

  const shadowGeometry = new CircleGeometry(1.05, 32);
  const shadowPaint = new ShaderMaterial({
    uniforms: { color: { value: new Color('#342632') } },
    vertexShader: `
      varying vec2 point;
      void main() {
        point = uv * 2.0 - 1.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 point;
      uniform vec3 color;
      void main() {
        float opacity = (1.0 - smoothstep(0.14, 1.0, length(point))) * 0.28;
        gl_FragColor = vec4(color, opacity);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
  });
  const shadow = new Mesh(shadowGeometry, shadowPaint);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0.1, 0.003, -0.18);
  shadow.scale.set(1.1, 0.7, 1);
  scene.add(shadow);

  const pet = sculptPet(kind);
  scene.add(pet.scope);
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let frame = 0;
  let stopped = false;
  let intersecting = true;
  let lastFrame = -1;
  let elapsed = 0;
  let actionStart = 0;
  let action: PetModelAction | null = null;
  pet.scope.rotation.y = kind === 'rabbit' ? 0.26 : -0.36;
  if (kind === 'fox') pet.scope.position.x = -0.18;

  function render() {
    if (!stopped) renderer.render(scene, camera);
  }

  function size() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height || stopped) return;
    const viewHeight = Math.max(3.18, (3.2 * height) / width);
    const viewWidth = (viewHeight * width) / height;
    camera.left = -viewWidth / 2;
    camera.right = viewWidth / 2;
    camera.top = viewHeight / 2;
    camera.bottom = -viewHeight / 2;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    render();
  }

  function canAnimate() {
    return !stopped && !motion.matches && intersecting && !document.hidden;
  }

  function tick(now: number) {
    frame = 0;
    if (!canAnimate()) return;
    if (lastFrame < 0) lastFrame = now - 34;
    if (now - lastFrame >= 33) {
      elapsed += Math.min(now - lastFrame, 90) / 1000;
      lastFrame = now;
      const duration = action === 'pat' ? 1.65 : action === 'feed' ? 1.7 : 1.25;
      const progress = action ? (elapsed - actionStart) / duration : 0;
      if (progress >= 1) action = null;
      pet.animate(elapsed, action, action ? Math.min(progress, 1) : 0);
      render();
    }
    frame = requestAnimationFrame(tick);
  }

  function refreshMotion() {
    if (canAnimate() && !frame) {
      lastFrame = -1;
      frame = requestAnimationFrame(tick);
    } else if (!canAnimate() && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    if (motion.matches) {
      action = null;
      pet.animate(0, null, 0);
      render();
    }
  }

  function contextLost(event: Event) {
    event.preventDefault();
    stopped = true;
    cancelAnimationFrame(frame);
    onLost();
  }

  const resize = new ResizeObserver(size);
  resize.observe(canvas);
  const intersection = new IntersectionObserver(([entry]) => {
    intersecting = entry?.isIntersecting ?? false;
    refreshMotion();
  });
  intersection.observe(canvas);
  if (motion.addEventListener) motion.addEventListener('change', refreshMotion);
  else motion.addListener(refreshMotion);
  document.addEventListener('visibilitychange', refreshMotion);
  canvas.addEventListener('webglcontextlost', contextLost);
  pet.animate(0, null, 0);
  size();
  refreshMotion();

  return {
    rotate(angle: number) {
      pet.scope.rotation.y += angle;
      render();
    },
    perform(next: PetModelAction) {
      if (!canAnimate()) return;
      action = next;
      actionStart = elapsed;
    },
    dispose() {
      stopped = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      intersection.disconnect();
      if (motion.removeEventListener) motion.removeEventListener('change', refreshMotion);
      else motion.removeListener(refreshMotion);
      document.removeEventListener('visibilitychange', refreshMotion);
      canvas.removeEventListener('webglcontextlost', contextLost);
      pet.dispose();
      plateGeometry.dispose();
      platePaint.dispose();
      shadowGeometry.dispose();
      shadowPaint.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
