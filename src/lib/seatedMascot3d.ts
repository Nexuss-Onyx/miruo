import * as THREE from 'three';
import { MASCOT_ASPECT } from './mascotTexture';

export interface SeatedMascotAssembly {
  root: THREE.Group;
  torsoGroup: THREE.Group;
  leftArmPivot: THREE.Group;
  rightArmPivot: THREE.Group;
  leftKneePivot: THREE.Group;
  rightKneePivot: THREE.Group;
  material: THREE.MeshPhysicalMaterial;
  setSurfaceTexture: (texture: THREE.Texture, isDark: boolean) => void;
  dispose: () => void;
}

/**
 * Trimmed body-and-hood silhouette profile [vNorm, radiusNorm] excluding the 2D painted
 * side arms so the articulated 3D arms & hands emerge seamlessly from the shoulder slope.
 */
const SILHOUETTE_PROFILE: ReadonlyArray<readonly [number, number]> = [
  [0.004, 0.022],
  [0.026, 0.100],
  [0.048, 0.136],
  [0.071, 0.162],
  [0.093, 0.181],
  [0.115, 0.196],
  [0.137, 0.207],
  [0.160, 0.216],
  [0.182, 0.223],
  [0.204, 0.226],
  [0.226, 0.229],
  [0.248, 0.229],
  [0.271, 0.227],
  [0.293, 0.224],
  [0.315, 0.218],
  [0.337, 0.210],
  [0.360, 0.198],
  [0.382, 0.183],
  [0.404, 0.164],
  [0.426, 0.144],
  [0.448, 0.132],
  [0.471, 0.127],
  [0.493, 0.128],
  [0.515, 0.131],
  [0.537, 0.134],
  [0.560, 0.138],
  [0.582, 0.142],
  [0.604, 0.146],
  [0.626, 0.151],
  [0.648, 0.156],
  [0.671, 0.162],
  [0.693, 0.168],
  [0.715, 0.174],
  [0.737, 0.180],
  [0.760, 0.185],
  [0.782, 0.190],
  [0.804, 0.194],
  [0.826, 0.198],
  [0.848, 0.201],
  [0.871, 0.203],
  [0.893, 0.204],
];

function sampleProfileRadius(v: number): number {
  if (v <= SILHOUETTE_PROFILE[0][0]) return SILHOUETTE_PROFILE[0][1];
  const last = SILHOUETTE_PROFILE[SILHOUETTE_PROFILE.length - 1];
  if (v >= last[0]) return last[1];

  for (let i = 0; i < SILHOUETTE_PROFILE.length - 1; i += 1) {
    const [v0, r0] = SILHOUETTE_PROFILE[i];
    const [v1, r1] = SILHOUETTE_PROFILE[i + 1];
    if (v >= v0 && v <= v1) {
      const t = (v - v0) / Math.max(1e-6, v1 - v0);
      return r0 + (r1 - r0) * t;
    }
  }
  return last[1];
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Builds high-density vertical ring positions concentrated around the hood visor opening
 * and lower dress folds for smooth curved silhouettes with zero polygon faceting.
 */
function buildAdaptiveVSteps(): number[] {
  const vs: number[] = [];
  const pushRange = (start: number, end: number, steps: number) => {
    for (let i = 0; i < steps; i += 1) {
      vs.push(start + ((end - start) * i) / steps);
    }
  };
  pushRange(0.004, 0.28, 18);
  pushRange(0.28, 0.47, 36); // extra-dense rings across hood brow & face opening
  pushRange(0.47, 0.62, 14);
  pushRange(0.62, 0.893, 28); // extra-dense rings across draped folded dress lap
  vs.push(0.893);
  return vs;
}

/**
 * Builds the volumetric upper body + folded A-line seated dress draping smoothly across
 * her lap and thighs with subtle sculptural pleats and a thickened hem underside.
 */
function createSeatedTorsoGeometry(seatTopY: number, scaleH: number): THREE.BufferGeometry {
  const vList = buildAdaptiveVSteps();
  const radialSegs = 96;
  const vStart = vList[0];

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let iy = 0; iy < vList.length; iy += 1) {
    const v = vList[iy];
    const r = sampleProfileRadius(v) * scaleH;

    const lapBlend = smoothstep(0.56, 0.893, v);
    const hemBlend = smoothstep(0.74, 0.893, v);
    const uprightProgress = Math.min(1, (v - vStart) / (0.78 - vStart));

    const uprightY = seatTopY + (1 - uprightProgress) * (0.76 * scaleH) + 0.06 * scaleH;
    const lapY = seatTopY + 0.095;
    const centerY = uprightY * (1 - lapBlend) + lapY * lapBlend;

    // Seated comfortably back against backrest while the flared dress drapes forward over lap
    const baseZ = -0.095 + uprightProgress * 0.04;
    const centerZ = baseZ + lapBlend * 0.19;

    const pitchForward = -lapBlend * 0.26;
    const cosP = Math.cos(pitchForward);
    const sinP = Math.sin(pitchForward);

    // Visor opening clamped cleanly above chin lip to prevent any chin rim artifact
    const visorY = smoothstep(0.326, 0.354, v) * (1 - smoothstep(0.410, 0.432, v));
    const rU = Math.min(0.49, (r / scaleH) / MASCOT_ASPECT);

    for (let ix = 0; ix <= radialSegs; ix += 1) {
      const phi = (ix / radialSegs) * Math.PI * 2;
      const sinPhi = Math.sin(phi);
      const cosPhi = Math.cos(phi);

      // Front of dress extends forward over seated thighs while back remains compact
      const baseDepth = v < 0.46 ? 0.96 : 0.78 + lapBlend * 0.16;
      let localX = r * sinPhi;
      let localZ = r * baseDepth * cosPhi;

      // Subtle sculptural dress pleats along the seated lap & front hem
      let foldLiftY = 0;
      if (lapBlend > 0.05 && cosPhi > -0.1) {
        const frontMask = smoothstep(-0.1, 0.65, cosPhi);
        const pleatWave =
          Math.cos(phi * 3.0) * 0.011 +
          Math.cos(phi * 5.0 + 0.4) * 0.005 -
          Math.cos(phi * 2.0) * 0.006;
        localZ += pleatWave * lapBlend * frontMask;

        // Arch dress front smoothly over the left & right thighs while draping down on outer sides
        const thighArch = Math.exp(-Math.pow((Math.abs(localX) - 0.094) / 0.088, 2));
        const sideDrop = smoothstep(0.48, 0.92, Math.abs(sinPhi));
        foldLiftY =
          hemBlend * frontMask * (thighArch * 0.022 - sideDrop * 0.096) +
          pleatWave * 0.35 * hemBlend * frontMask;
      }

      // Deepened 3D hood visor overhang recess for crisp brow shadow
      if (visorY > 0 && cosPhi > 0.32) {
        const visorX = 1 - smoothstep(0.54, 0.80, Math.abs(sinPhi));
        const recess = 0.036 * scaleH * visorY * visorX * smoothstep(0.32, 0.65, cosPhi);
        localZ -= recess;
      }

      const rotY = -localZ * sinP;
      const rotZ = localZ * cosP;

      const wx = localX;
      let wy = centerY + rotY + foldLiftY;
      const wz = centerZ + rotZ;

      // Rest outer/back skirt bottom softly on seat cushion
      if (lapBlend > 0.25 && wy < seatTopY + 0.004) {
        wy = seatTopY + 0.004;
      }

      positions.push(wx, wy, wz);

      let u: number;
      if (cosPhi >= 0) {
        const rawU = 0.5 + (localX / scaleH) / MASCOT_ASPECT;
        if (v > 0.50) {
          // Wider UV sampling across the robe body so we pick up the warm
          // ivory-to-taupe ceramic gradient rather than just the bright center strip.
          const robeClamp = Math.min(rU * 0.92, 0.19);
          u = Math.max(0.5 - robeClamp, Math.min(0.5 + robeClamp, rawU));
        } else {
          u = rawU;
        }
      } else {
        const backDepth = Math.abs(cosPhi);
        const rimFactor = v > 0.50 ? Math.min(rU * 0.88, 0.16) : rU * (0.95 - backDepth * 0.03);
        const rimU = 0.5 + Math.sign(sinPhi || 1) * rimFactor;
        const frontEdgeU = 0.5 + (localX / scaleH) / MASCOT_ASPECT;
        const blend = smoothstep(0, 0.28, backDepth);
        u = frontEdgeU * (1 - blend) + rimU * blend;
      }

      uvs.push(Math.max(0.01, Math.min(0.99, u)), 1 - v);
    }
  }

  // Add inner turned-under dress hem ring for physical skirt thickness & underside shadow
  const hemRingStart = (vList.length - 1) * (radialSegs + 1);
  const innerHemRingStart = vList.length * (radialSegs + 1);
  for (let ix = 0; ix <= radialSegs; ix += 1) {
    const srcIdx = hemRingStart + ix;
    const x = positions[srcIdx * 3];
    const y = positions[srcIdx * 3 + 1];
    const z = positions[srcIdx * 3 + 2];
    positions.push(x * 0.88, Math.max(seatTopY + 0.002, y + 0.012), z * 0.88);
    // Sample slightly darker warm hem shadow tone
    uvs.push(0.49, 1 - 0.86);
  }

  const rowStride = radialSegs + 1;
  for (let iy = 0; iy < vList.length - 1; iy += 1) {
    for (let ix = 0; ix < radialSegs; ix += 1) {
      const a = iy * rowStride + ix;
      const b = a + 1;
      const c = a + rowStride;
      const d = c + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  // Connect outer hem to inner turned-under hem rim
  for (let ix = 0; ix < radialSegs; ix += 1) {
    const a = hemRingStart + ix;
    const b = a + 1;
    const c = innerHemRingStart + ix;
    const d = c + 1;
    indices.push(a, c, b);
    indices.push(b, c, d);
  }

  const topCenterIdx = positions.length / 3;
  positions.push(0, seatTopY + 0.76 * scaleH + 0.062 * scaleH, -0.095);
  uvs.push(0.5, 1 - vStart);
  for (let ix = 0; ix < radialSegs; ix += 1) {
    indices.push(topCenterIdx, ix + 1, ix);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Remaps UVs of a primitive/lathe/tube geometry into a clean ceramic sub-rectangle
 * of the Miruo texture so arms, hands, legs, and shoes match the exact body tone.
 */
function remapGeometryUvs(
  geo: THREE.BufferGeometry,
  uMin: number,
  uMax: number,
  vTop: number,
  vBottom: number,
) {
  const uv = geo.getAttribute('uv');
  if (!uv) return;
  for (let i = 0; i < uv.count; i += 1) {
    const rawU = uv.getX(i);
    const rawV = uv.getY(i);
    const mappedU = uMin + rawU * (uMax - uMin);
    const mappedV = 1 - (vBottom - rawV * (vBottom - vTop));
    uv.setXY(i, mappedU, mappedV);
  }
  uv.needsUpdate = true;
}

/**
 * Builds a seamless organic sleeve/arm emerging directly from the upper torso slope
 * (without protruding shoulder spheres) and ending in a soft sculpted hand resting
 * on the folded dress lap.
 */
function buildSculptedArmGeometry(side: -1 | 1): {
  armGeo: THREE.BufferGeometry;
  handGeo: THREE.BufferGeometry;
  handPos: THREE.Vector3;
} {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(side * 0.075, -0.165, 0.085),
    new THREE.Vector3(side * 0.042, -0.315, 0.245),
    new THREE.Vector3(side * -0.01, -0.355, 0.315),
  ]);

  const armGeo = new THREE.TubeGeometry(curve, 28, 0.065, 22, false);
  const posAttr = armGeo.getAttribute('position');
  const radialSegs = 22;
  const tubularSegs = 28;
  for (let i = 0; i <= tubularSegs; i += 1) {
    const t = i / tubularSegs;
    const center = curve.getPointAt(t);
    const scaleR = 1.08 - 0.22 * smoothstep(0.1, 1.0, t);
    for (let j = 0; j <= radialSegs; j += 1) {
      const idx = i * (radialSegs + 1) + j;
      const vx = posAttr.getX(idx);
      const vy = posAttr.getY(idx);
      const vz = posAttr.getZ(idx);
      posAttr.setXYZ(
        idx,
        center.x + (vx - center.x) * scaleR,
        center.y + (vy - center.y) * scaleR,
        center.z + (vz - center.z) * scaleR,
      );
    }
  }
  posAttr.needsUpdate = true;
  armGeo.computeVertexNormals();
  // Sample clean mid-torso ceramic gradient (matches sleeve shading without chalkiness)
  remapGeometryUvs(armGeo, 0.38, 0.62, 0.58, 0.78);

  const handGeo = new THREE.SphereGeometry(0.062, 24, 18);
  handGeo.scale(0.88, 0.72, 1.18);
  remapGeometryUvs(handGeo, 0.40, 0.60, 0.60, 0.76);

  return {
    armGeo,
    handGeo,
    handPos: new THREE.Vector3(side * -0.015, -0.36, 0.328),
  };
}

/**
 * Builds a chunky, broad flat-soled rounded Miruo ceramic shoe.
 */
function buildSculptedShoeGeometry(): THREE.BufferGeometry {
  const shoePoints = [
    new THREE.Vector2(0.001, -0.056),
    new THREE.Vector2(0.078, -0.056),
    new THREE.Vector2(0.094, -0.044),
    new THREE.Vector2(0.098, -0.015),
    new THREE.Vector2(0.094, 0.024),
    new THREE.Vector2(0.078, 0.056),
    new THREE.Vector2(0.001, 0.066),
  ];
  const geo = new THREE.LatheGeometry(shoePoints, 32);
  geo.scale(0.95, 1.0, 1.26);
  remapGeometryUvs(geo, 0.38, 0.62, 0.66, 0.84);
  return geo;
}

/**
 * Builds the oversized seated 3D Miruo mascot dominating the mini chair,
 * with warm porcelain material calibration, draped folded dress over her lap,
 * seamless curved arms & hands, and chunky flat-soled shoes dangling slightly
 * above the floor.
 */
export function buildSeatedMiruoMascot(seatTopY: number): SeatedMascotAssembly {
  const root = new THREE.Group();
  root.name = 'SeatedMiruoRoot';

  const torsoGroup = new THREE.Group();
  torsoGroup.name = 'SeatedMiruoTorso';
  root.add(torsoGroup);

  // Warm matte porcelain — no emissive at all; let studio lighting handle
  // shadow gradients naturally so the ceramic warmth isn't blown out to white.
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xe8dcc8, // warm ivory-taupe base (darker than texture so multiply doesn't wash out)
    roughness: 0.52,
    metalness: 0.0,
    clearcoat: 0.12,
    clearcoatRoughness: 0.44,
    sheen: 0.08,
    sheenRoughness: 0.75,
    sheenColor: new THREE.Color(0xd4c4a8), // warm taupe sheen matching reference shadow tones
    envMapIntensity: 0.28,
  });

  const disposableGeometries: THREE.BufferGeometry[] = [];
  const trackGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
    disposableGeometries.push(geo);
    return geo;
  };

  const scaleH = 1.94;
  const torsoGeo = trackGeo(createSeatedTorsoGeometry(seatTopY, scaleH));
  const torsoMesh = new THREE.Mesh(torsoGeo, material);
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = true;
  torsoGroup.add(torsoMesh);

  // Articulated 3D arms tucked smoothly into the upper torso slope & resting on lap
  const createArm = (side: -1 | 1): THREE.Group => {
    const armPivot = new THREE.Group();
    armPivot.position.set(side * 0.205, seatTopY + 0.54, -0.055);
    torsoGroup.add(armPivot);

    const { armGeo, handGeo, handPos } = buildSculptedArmGeometry(side);
    trackGeo(armGeo);
    trackGeo(handGeo);

    const armMesh = new THREE.Mesh(armGeo, material);
    armMesh.castShadow = true;
    armMesh.receiveShadow = true;
    armPivot.add(armMesh);

    const handMesh = new THREE.Mesh(handGeo, material);
    handMesh.position.copy(handPos);
    handMesh.rotation.x = 0.24;
    handMesh.rotation.y = side * -0.22;
    handMesh.castShadow = true;
    handMesh.receiveShadow = true;
    armPivot.add(handMesh);

    return armPivot;
  };

  const leftArmPivot = createArm(-1);
  const rightArmPivot = createArm(1);

  // Chunky Miruo legs & broad flat-soled shoes emerging cleanly beneath the folded dress hem
  const legRadius = 0.086;
  const thighShaftLen = 0.22;
  const shinShaftLen = 0.34;

  const thighGeo = trackGeo(new THREE.CapsuleGeometry(legRadius, thighShaftLen, 14, 26));
  remapGeometryUvs(thighGeo, 0.38, 0.62, 0.60, 0.78);

  const shinGeo = trackGeo(new THREE.CapsuleGeometry(legRadius, shinShaftLen, 14, 26));
  remapGeometryUvs(shinGeo, 0.38, 0.62, 0.64, 0.82);

  const shoeGeo = trackGeo(buildSculptedShoeGeometry());

  const kneeY = seatTopY + 0.054;
  const kneeZ = 0.405;
  const legOffsetX = 0.094;

  const createFoldedLeg = (side: -1 | 1): THREE.Group => {
    const x = side * legOffsetX;

    const thighMesh = new THREE.Mesh(thighGeo, material);
    thighMesh.rotation.x = Math.PI / 2;
    thighMesh.position.set(x, kneeY, kneeZ - thighShaftLen * 0.5);
    thighMesh.castShadow = true;
    thighMesh.receiveShadow = true;
    torsoGroup.add(thighMesh);

    const kneePivot = new THREE.Group();
    kneePivot.position.set(x, kneeY, kneeZ);
    root.add(kneePivot);

    const shinMesh = new THREE.Mesh(shinGeo, material);
    shinMesh.position.set(0, -shinShaftLen * 0.5, 0);
    shinMesh.castShadow = true;
    shinMesh.receiveShadow = true;
    kneePivot.add(shinMesh);

    const shoeMesh = new THREE.Mesh(shoeGeo, material);
    shoeMesh.position.set(0, -shinShaftLen - 0.048, 0.032);
    shoeMesh.castShadow = true;
    shoeMesh.receiveShadow = true;
    kneePivot.add(shoeMesh);

    return kneePivot;
  };

  const leftKneePivot = createFoldedLeg(-1);
  const rightKneePivot = createFoldedLeg(1);

  return {
    root,
    torsoGroup,
    leftArmPivot,
    rightArmPivot,
    leftKneePivot,
    rightKneePivot,
    material,
    setSurfaceTexture: (texture: THREE.Texture, isDark: boolean) => {
      material.map = texture;
      // No emissive / emissiveMap — let studio lights create natural shadow gradients
      // so the warm ceramic ivory-to-taupe tones from the texture aren't blown to white.
      material.color.setHex(isDark ? 0xddd0bc : 0xe6dac6);
      material.needsUpdate = true;
    },
    dispose: () => {
      disposableGeometries.forEach((geo) => geo.dispose());
      material.dispose();
    },
  };
}
