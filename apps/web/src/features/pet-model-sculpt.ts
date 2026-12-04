import {
  BufferAttribute,
  BufferGeometry,
  CatmullRomCurve3,
  Color,
  Group,
  Mesh,
  MeshStandardMaterial,
  SphereGeometry,
  Vector3,
} from 'three';

export type PetModelKind = 'rabbit' | 'fox';
export type PetModelAction = 'feed' | 'play' | 'pat';

type Point = [number, number, number];
type Profile = [Point, number, number];
type Paint = { base: string; accent: string; weight: (point: Vector3) => number };

function fade(value: number, low: number, high: number) {
  const weight = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return weight * weight * (3 - 2 * weight);
}

const rabbitPalette = {
  fur: '#f5e3cb',
  cream: '#fff7e9',
  ear: '#bb876c',
  lining: '#dfa89d',
  blush: '#e7a796',
  nose: '#ab685d',
  dark: '#35242b',
  iris: '#8d5643',
  shine: '#fffbef',
};
const foxPalette = {
  fur: '#d66933',
  cream: '#fff0d5',
  ear: '#ac4927',
  lining: '#d58270',
  blush: '#eb8855',
  nose: '#3f2425',
  dark: '#2d2025',
  iris: '#92523a',
  shine: '#fffbef',
};

export function sculptPet(kind: PetModelKind) {
  const rabbit = kind === 'rabbit';
  const palette = rabbit ? rabbitPalette : foxPalette;
  const scope = new Group();
  const body = new Group();
  scope.add(body);
  const sphere = new SphereGeometry(1, 24, 16);
  const materials = new Map<string, MeshStandardMaterial>();
  const geometries = new Set<BufferGeometry>([sphere]);
  const vertexPaint = new MeshStandardMaterial({ vertexColors: true, roughness: 0.88 });

  function material(color: string) {
    const old = materials.get(color);
    if (old) return old;
    const next = new MeshStandardMaterial({
      color,
      roughness: color === palette.dark ? 0.38 : 0.87,
    });
    materials.set(color, next);
    return next;
  }

  function applyPaint(geometry: BufferGeometry, paint: Paint) {
    const points = geometry.getAttribute('position');
    const colors = new Float32Array(points.count * 3);
    const base = new Color(paint.base);
    const accent = new Color(paint.accent);
    const point = new Vector3();
    const blend = new Color();
    for (let vertex = 0; vertex < points.count; vertex++) {
      point.fromBufferAttribute(points, vertex);
      blend.copy(base).lerp(accent, paint.weight(point));
      colors.set([blend.r, blend.g, blend.b], vertex * 3);
    }
    geometry.setAttribute('color', new BufferAttribute(colors, 3));
  }

  function ellipsoid(parent: Group, color: string | Paint, point: Point, size: Point, roll = 0) {
    const geometry = typeof color === 'string' ? sphere : new SphereGeometry(1, 48, 32);
    geometries.add(geometry);
    if (typeof color !== 'string') applyPaint(geometry, color);
    const mesh = new Mesh(geometry, typeof color === 'string' ? material(color) : vertexPaint);
    mesh.position.set(...point);
    mesh.scale.set(...size);
    mesh.rotation.z = roll;
    parent.add(mesh);
    return mesh;
  }

  // Sweep elliptical sections along a curved center line. The local cross section follows
  // the curve, so ears and the fox's tail taper and bend without visible spherical joints.
  function sweep(
    parent: Group,
    profile: Profile[],
    base: string,
    accent: string,
    weight: (time: number, angle: number) => number,
  ) {
    const segments = 32;
    const sides = 24;
    const curve = new CatmullRomCurve3(
      profile.map(([point]) => new Vector3(...point)),
      false,
      'catmullrom',
      0.5,
    );
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const geometry = new BufferGeometry();
    const baseColor = new Color(base);
    const accentColor = new Color(accent);
    const blendColor = new Color();
    for (let row = 0; row <= segments; row++) {
      const time = row / segments;
      const center = curve.getPoint(time);
      const tangent = curve.getTangent(time);
      const across = new Vector3(0, 0, 1).cross(tangent).normalize();
      const depth = tangent.clone().cross(across);
      const profileIndex = time * (profile.length - 1);
      const lower = Math.min(Math.floor(profileIndex), profile.length - 2);
      const blend = profileIndex - lower;
      const from = profile[lower]!;
      const to = profile[lower + 1]!;
      const width = from[1] + (to[1] - from[1]) * blend;
      const thickness = from[2] + (to[2] - from[2]) * blend;
      for (let col = 0; col < sides; col++) {
        const angle = (col / sides) * Math.PI * 2;
        const point = center
          .clone()
          .addScaledVector(across, Math.cos(angle) * width)
          .addScaledVector(depth, Math.sin(angle) * thickness);
        positions.push(point.x, point.y, point.z);
        blendColor.copy(baseColor).lerp(accentColor, weight(time, angle));
        colors.push(blendColor.r, blendColor.g, blendColor.b);
      }
      if (row === segments) continue;
      for (let col = 0; col < sides; col++) {
        const start = row * sides + col;
        const next = row * sides + ((col + 1) % sides);
        indices.push(start, next, start + sides, next, next + sides, start + sides);
      }
    }
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
    geometry.setAttribute('color', new BufferAttribute(new Float32Array(colors), 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    geometries.add(geometry);
    parent.add(new Mesh(geometry, vertexPaint));
  }

  const torso = new Group();
  body.add(torso);
  ellipsoid(
    torso,
    {
      base: palette.fur,
      accent: palette.cream,
      weight: ({ x, y, z }) => fade(z - Math.abs(x) * 0.33 + y * 0.18, 0.57, 0.69),
    },
    [0, 0.65, -0.15],
    rabbit ? [0.67, 0.61, 0.59] : [0.55, 0.62, 0.65],
  );
  const feet: Mesh[] = [];
  for (const side of [-1, 1]) {
    ellipsoid(
      body,
      palette.fur,
      [side * 0.43, 0.37, -0.2],
      rabbit ? [0.33, 0.35, 0.42] : [0.29, 0.34, 0.38],
    );
    ellipsoid(
      body,
      rabbit ? palette.fur : palette.ear,
      [side * 0.48, 0.15, 0.03],
      [0.26, 0.14, 0.38],
      side * 0.04,
    );
    const foot = ellipsoid(
      body,
      rabbit ? palette.fur : palette.dark,
      [side * 0.2, 0.17, 0.375],
      rabbit ? [0.137, 0.165, 0.22] : [0.145, 0.13, 0.192],
      side * -0.1,
    );
    feet.push(foot);
    if (!rabbit) {
      ellipsoid(body, palette.fur, [side * 0.215, 0.35, 0.26], [0.143, 0.25, 0.17], side * -0.1);
    }
  }

  const tail = new Group();
  tail.position.set(0.37, 0.43, -0.56);
  body.add(tail);
  if (rabbit) {
    ellipsoid(tail, palette.cream, [0.08, 0.03, -0.13], [0.25, 0.23, 0.23]);
  } else {
    sweep(
      tail,
      [
        [[0, 0, 0], 0.13, 0.13],
        [[0.34, -0.15, -0.03], 0.23, 0.23],
        [[0.68, -0.22, 0.27], 0.27, 0.26],
        [[0.77, -0.19, 0.63], 0.25, 0.21],
        [[0.63, -0.18, 0.96], 0.18, 0.16],
        [[0.41, -0.15, 1.13], 0.006, 0.008],
      ],
      palette.fur,
      palette.cream,
      (time, angle) => fade(time + Math.cos(angle * 2) * 0.038, 0.64, 0.72),
    );
  }

  const head = new Group();
  head.position.set(0, 1.3, 0.18);
  body.add(head);
  ellipsoid(head, palette.fur, [0, 0.04, 0], rabbit ? [0.65, 0.51, 0.47] : [0.61, 0.43, 0.44]);
  const ears: Group[] = [];
  const eyes: Group[] = [];
  for (const side of [-1, 1]) {
    const ear = new Group();
    ear.position.set(side * (rabbit ? 0.42 : 0.37), rabbit ? 0.41 : 0.29, -0.11);
    head.add(ear);
    ears.push(ear);
    if (rabbit) {
      sweep(
        ear,
        [
          [[0, 0, -0.03], 0.12, 0.09],
          [[side * 0.16, -0.04, 0], 0.18, 0.12],
          [[side * 0.25, -0.31, 0.03], 0.176, 0.13],
          [[side * 0.25, -0.65, 0.06], 0.141, 0.105],
          [[side * 0.19, -0.91, 0.09], 0.006, 0.006],
        ],
        palette.ear,
        palette.lining,
        (time, angle) =>
          fade(Math.sin(angle), 0.76, 0.93) * fade(time, 0.19, 0.27) * (1 - fade(time, 0.79, 0.92)),
      );
    } else {
      sweep(
        ear,
        [
          [[0, -0.08, 0], 0.24, 0.12],
          [[side * 0.032, 0.12, -0.01], 0.216, 0.1],
          [[side * 0.091, 0.33, -0.025], 0.143, 0.08],
          [[side * 0.158, 0.54, -0.045], 0.065, 0.034],
          [[side * 0.172, 0.63, -0.035], 0.005, 0.005],
        ],
        palette.ear,
        palette.lining,
        (time, angle) =>
          fade(Math.sin(angle), 0.6, 0.82) * fade(time, 0.07, 0.19) * (1 - fade(time, 0.81, 0.97)),
      );
    }

    const cheek = ellipsoid(
      head,
      palette.cream,
      [side * (rabbit ? 0.19 : 0.315), rabbit ? -0.108 : -0.151, rabbit ? 0.292 : 0.23],
      rabbit ? [0.34, 0.22, 0.215] : [0.315, 0.178, 0.194],
      side * (rabbit ? 0.04 : 0.26),
    );
    cheek.rotation.y = side * 0.34;
    if (rabbit) {
      const blush = ellipsoid(
        head,
        palette.blush,
        [side * 0.388, -0.114, 0.457],
        [0.076, 0.035, 0.017],
        side * 0.1,
      );
      blush.rotation.y = side * 0.57;
    }

    const eye = new Group();
    eye.position.set(side * (rabbit ? 0.31 : 0.31), rabbit ? 0.1 : 0.1, rabbit ? 0.402 : 0.379);
    eye.rotation.set(-0.08, side * 0.37, side * (rabbit ? 0.05 : 0.16));
    head.add(eye);
    eyes.push(eye);
    ellipsoid(eye, palette.dark, [0, 0, 0], rabbit ? [0.109, 0.133, 0.058] : [0.107, 0.12, 0.057]);
    ellipsoid(eye, palette.iris, [0.012, -0.032, 0.039], [0.074, 0.078, 0.028]);
    ellipsoid(eye, palette.dark, [0.001, 0.001, 0.053], [0.058, 0.083, 0.024]);
    ellipsoid(eye, palette.shine, [-0.027, 0.046, 0.069], [0.034, 0.03, 0.012]);
    ellipsoid(eye, palette.shine, [0.044, -0.044, 0.067], [0.013, 0.012, 0.007]);
  }

  const muzzle = new Group();
  muzzle.position.set(0, rabbit ? -0.13 : -0.14, rabbit ? 0.414 : 0.34);
  head.add(muzzle);
  if (!rabbit) {
    const snout = ellipsoid(muzzle, palette.fur, [0, 0.034, 0.109], [0.217, 0.147, 0.27]);
    snout.rotation.x = 0.22;
  }
  const muzzleDepth = rabbit ? 0.094 : 0.22;
  ellipsoid(
    muzzle,
    palette.cream,
    [0, -0.066, muzzleDepth],
    rabbit ? [0.133, 0.078, 0.078] : [0.18, 0.1, 0.16],
  );
  for (const side of [-1, 1]) {
    ellipsoid(
      muzzle,
      palette.cream,
      [side * 0.069, -0.024, muzzleDepth],
      rabbit ? [0.099, 0.076, 0.075] : [0.13, 0.1, 0.169],
    );
  }
  ellipsoid(
    muzzle,
    palette.nose,
    [0, 0.027, rabbit ? 0.165 : 0.393],
    rabbit ? [0.051, 0.034, 0.024] : [0.079, 0.052, 0.043],
  );
  if (rabbit) {
    ellipsoid(muzzle, palette.cream, [-0.013, 0.039, 0.184], [0.018, 0.006, 0.006]);
    ellipsoid(muzzle, palette.nose, [0, -0.018, 0.165], [0.007, 0.032, 0.007]);
  }

  function animate(time: number, action: PetModelAction | null, progress: number) {
    const breath = Math.sin(time * 2.15);
    const blinkPhase = (time + 1.3) % 4.7;
    const blink = blinkPhase < 0.16 ? Math.sin((blinkPhase / 0.16) * Math.PI) : 0;
    const envelope = Math.sin(progress * Math.PI);
    const jump = action === 'play' ? Math.sin(progress * Math.PI * 2) ** 2 * envelope : 0;
    const chew = action === 'feed' ? Math.sin(progress * Math.PI * 9) * envelope : 0;
    const snuggle = action === 'pat' ? envelope : 0;
    body.position.y = jump * (rabbit ? 0.52 : 0.29);
    body.rotation.z = jump * 0.14;
    body.scale.set(1 - 0.055 * jump, 1 + 0.09 * jump - snuggle * 0.025, 1 - 0.04 * jump);
    torso.scale.set(1 + breath * 0.013, 1 + breath * 0.017, 1 + breath * 0.018);
    head.position.y = 1.3 + breath * 0.018 + jump * 0.08 - snuggle * 0.028;
    head.rotation.x = breath * 0.033 + (action === 'feed' ? envelope * 0.32 : 0) - snuggle * 0.08;
    head.rotation.z = Math.sin(time * 1.04) * 0.035 - snuggle * 0.18;
    head.rotation.y = Math.sin(time * 0.85) * 0.05 + snuggle * 0.19;
    muzzle.position.y = (rabbit ? -0.13 : -0.14) + chew * 0.024;
    muzzle.scale.y = 1 + chew * 0.12;
    tail.rotation.y = Math.sin(time * 2.1) * 0.08 + jump * 0.27;
    tail.rotation.x = Math.sin(time * 1.8) * 0.05 - snuggle * 0.13;
    ears.forEach((ear, index) => {
      const side = index === 0 ? -1 : 1;
      ear.rotation.x = Math.sin(time * 2.2 + index) * 0.045 - jump * (rabbit ? 0.45 : 0.24);
      ear.rotation.z = side * (Math.sin(time * 1.6 + index) * 0.027 - jump * 0.18 + snuggle * 0.08);
    });
    eyes.forEach((eye) => {
      eye.scale.y = 1 - 0.91 * Math.max(blink, snuggle * 0.84);
    });
    feet.forEach((foot, index) => {
      foot.position.y = 0.17 + jump * (index === 0 ? 0.14 : 0.085);
      foot.rotation.x = -jump * 0.35;
    });
  }

  return {
    scope,
    animate,
    dispose() {
      geometries.forEach((geometry) => geometry.dispose());
      materials.forEach((paint) => paint.dispose());
      vertexPaint.dispose();
    },
  };
}
