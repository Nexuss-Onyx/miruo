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
  setSurfaceTexture: (texture: THREE.Texture) => void;
  dispose: () => void;
}

/**
 * Trimmed body-and-hood silhouette profile [vNorm, radiusNorm] excluding the 2D painted
 * side arms so the articulated 3D arms & hands sit cleanly outside the A-line robe.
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
  [0.515, 0.132],
  [0.537, 0.136],
  [0.560, 0.139],
  [0.582, 0.141],
  [0.604, 0.144],
  [0.626, 0.147],
  [0.648, 0.151],
  [0.671, 0.155],
  [0.693, 0.159],
  [0.715, 0.163],
  [0.737, 0.167],
  [0.760, 0.171],
  [0.782, 0.175],
  [0.804, 0.178],
  [0.826, 0.180],
  [0.848, 0.181],
  [0.871, 0.182],
  [0.893, 0.170],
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
 * Builds the volumetric upper body + seated lap mesh matching the real Miruo silhouette,
 * with deepened hood visor recess and clean robe-only UVs (no painted side-arm seams).
 */
function createSeatedTorsoGeometry(seatTopY: number, scaleH: number): THREE.BufferGeometry {
  const vSteps = 60;
  const radialSegs = 68;
  const vStart = 0.004;
  const vEnd = 0.893;

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let iy = 0; iy <= vSteps; iy += 1) {
    const ringT = iy / vSteps;
    const v = vStart + (vEnd - vStart) * ringT;
    const r = sampleProfileRadius(v) * scaleH;

    const lapBlend = smoothstep(0.60, 0.893, v);
    const uprightProgress = Math.min(1, (v - vStart) / (0.78 - vStart));

    const uprightY = seatTopY + (1 - uprightProgress) * (0.76 * scaleH) + 0.06 * scaleH;
    const lapY = seatTopY + 0.036 * scaleH;
    const centerY = uprightY * (1 - lapBlend) + lapY * lapBlend;

    const baseZ = -0.09 + uprightProgress * 0.035;
    const centerZ = baseZ + lapBlend * 0.165;

    const pitchForward = lapBlend * 0.34;
    const cosP = Math.cos(pitchForward);
    const sinP = Math.sin(pitchForward);

    const visorY = smoothstep(0.325, 0.352, v) * (1 - smoothstep(0.415, 0.445, v));
    const rU = Math.min(0.49, (r / scaleH) / MASCOT_ASPECT);

    for (let ix = 0; ix <= radialSegs; ix += 1) {
      const phi = (ix / radialSegs) * Math.PI * 2;
      const sinPhi = Math.sin(phi);
      const cosPhi = Math.cos(phi);

      const depthScale = v < 0.46 ? 0.96 : 0.78;
      let localX = r * sinPhi;
      let localZ = r * depthScale * cosPhi;

      // Deepened 3D hood visor overhang recess for crisp brow shadow
      if (visorY > 0 && cosPhi > 0.32) {
        const visorX = 1 - smoothstep(0.55, 0.82, Math.abs(sinPhi));
        const recess = 0.034 * scaleH * visorY * visorX * smoothstep(0.32, 0.65, cosPhi);
        localZ -= recess;
      }

      const rotY = -localZ * sinP;
      const rotZ = localZ * cosP;

      let wx = localX;
      let wy = centerY + rotY;
      const wz = centerZ + rotZ;

      if (lapBlend > 0.25 && wy < seatTopY + 0.004) {
        wy = seatTopY + 0.004;
      }

      if (iy === vSteps) {
        wx *= 0.93;
      }

      positions.push(wx, wy, wz);

      // Keep torso UVs inside the clean robe width below the neck so 2D painted arm creases
      // don't appear beneath the real 3D arms
      let u: number;
      if (cosPhi >= 0) {
        const rawU = 0.5 + (localX / scaleH) / MASCOT_ASPECT;
        if (v > 0.50) {
          const robeClamp = Math.min(rU * 0.86, 0.13);
          u = Math.max(0.5 - robeClamp, Math.min(0.5 + robeClamp, rawU));
        } else {
          u = rawU;
        }
      } else {
        const backDepth = Math.abs(cosPhi);
        const rimFactor = v > 0.50 ? Math.min(rU * 0.82, 0.115) : rU * (0.95 - backDepth * 0.03);
        const rimU = 0.5 + Math.sign(sinPhi || 1) * rimFactor;
        const frontEdgeU = 0.5 + (localX / scaleH) / MASCOT_ASPECT;
        const blend = smoothstep(0, 0.28, backDepth);
        u = frontEdgeU * (1 - blend) + rimU * blend;
      }

      uvs.push(Math.max(0.01, Math.min(0.99, u)), 1 - v);
    }
  }

  const rowStride = radialSegs + 1;
  for (let iy = 0; iy < vSteps; iy += 1) {
    for (let ix = 0; ix < radialSegs; ix += 1) {
      const a = iy * rowStride + ix;
      const b = a + 1;
      const c = a + rowStride;
      const d = c + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const topCenterIdx = positions.length / 3;
  positions.push(0, seatTopY + 0.76 * scaleH + 0.062 * scaleH, -0.09);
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
 * Creates a smooth tapered ceramic arm + rounded mitten hand following a natural seated
 * curve from shoulder down onto Miruo's lap/thigh.
 */
function buildSculptedArmGeometry(side: -1 | 1): {
  armGeo: THREE.BufferGeometry;
  shoulderCapGeo: THREE.BufferGeometry;
  handGeo: THREE.BufferGeometry;
  handPos: THREE.Vector3;
} {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(side * 0.062, -0.14, 0.085),
    new THREE.Vector3(side * 0.018, -0.25, 0.215),
    new THREE.Vector3(side * -0.036, -0.282, 0.275),
  ]);

  const armGeo = new THREE.TubeGeometry(curve, 24, 0.048, 18, false);
  // Gently taper arm radius slightly toward the wrist for soft toy proportions
  const posAttr = armGeo.getAttribute('position');
  const radialSegs = 18;
  const tubularSegs = 24;
  for (let i = 0; i <= tubularSegs; i += 1) {
    const t = i / tubularSegs;
    const center = curve.getPointAt(t);
    const scaleR = 1.04 - 0.16 * smoothstep(0.15, 1.0, t);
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
  remapGeometryUvs(armGeo, 0.46, 0.54, 0.60, 0.72);

  const shoulderCapGeo = new THREE.SphereGeometry(0.05, 18, 14);
  remapGeometryUvs(shoulderCapGeo, 0.46, 0.54, 0.60, 0.68);

  // Soft sculpted mitten-like hand resting gently on lap
  const handGeo = new THREE.SphereGeometry(0.054, 22, 16);
  handGeo.scale(0.95, 0.78, 1.24);
  remapGeometryUvs(handGeo, 0.46, 0.54, 0.62, 0.73);

  return {
    armGeo,
    shoulderCapGeo,
    handGeo,
    handPos: new THREE.Vector3(side * -0.04, -0.285, 0.288),
  };
}

/**
 * Builds a chunky tapered ceramic lower-leg + broad flat-soled rounded Miruo shoe.
 */
function buildSculptedShoeGeometry(): THREE.BufferGeometry {
  const shoePoints = [
    new THREE.Vector2(0.001, -0.052),
    new THREE.Vector2(0.068, -0.052), // crisp flat sole base
    new THREE.Vector2(0.082, -0.042),
    new THREE.Vector2(0.086, -0.015),
    new THREE.Vector2(0.082, 0.022),
    new THREE.Vector2(0.068, 0.052),
    new THREE.Vector2(0.001, 0.062),
  ];
  const geo = new THREE.LatheGeometry(shoePoints, 28);
  geo.scale(0.94, 1.0, 1.26); // broad rounded oval toe pointing forward (+Z)
  remapGeometryUvs(geo, 0.46, 0.54, 0.66, 0.78);
  return geo;
}

/**
 * Builds the oversized seated 3D Miruo mascot dominating the mini chair,
 * featuring articulated curved arms & soft hands resting on her lap,
 * seamless ball-jointed bent knees, and chunky flat-soled shoes dangling
 * slightly above the floor.
 */
export function buildSeatedMiruoMascot(seatTopY: number): SeatedMascotAssembly {
  const root = new THREE.Group();
  root.name = 'SeatedMiruoRoot';

  const torsoGroup = new THREE.Group();
  torsoGroup.name = 'SeatedMiruoTorso';
  root.add(torsoGroup);

  const material = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0.44,
    metalness: 0.01,
    clearcoat: 0.22,
    clearcoatRoughness: 0.36,
    sheen: 0.14,
    sheenRoughness: 0.75,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.13,
  });

  const disposableGeometries: THREE.BufferGeometry[] = [];
  const trackGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
    disposableGeometries.push(geo);
    return geo;
  };

  // Larger scale so Miruo dominates the compact mini chair
  const scaleH = 1.48;
  const torsoGeo = trackGeo(createSeatedTorsoGeometry(seatTopY, scaleH));
  const torsoMesh = new THREE.Mesh(torsoGeo, material);
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = true;
  torsoGroup.add(torsoMesh);

  // Articulated 3D arms & hands resting gently on her seated lap
  const createArm = (side: -1 | 1): THREE.Group => {
    const armPivot = new THREE.Group();
    armPivot.position.set(side * 0.198, seatTopY + 0.415, -0.045);
    torsoGroup.add(armPivot);

    const { armGeo, shoulderCapGeo, handGeo, handPos } = buildSculptedArmGeometry(side);
    trackGeo(armGeo);
    trackGeo(shoulderCapGeo);
    trackGeo(handGeo);

    const shoulderMesh = new THREE.Mesh(shoulderCapGeo, material);
    shoulderMesh.castShadow = true;
    shoulderMesh.receiveShadow = true;
    armPivot.add(shoulderMesh);

    const armMesh = new THREE.Mesh(armGeo, material);
    armMesh.castShadow = true;
    armMesh.receiveShadow = true;
    armPivot.add(armMesh);

    const handMesh = new THREE.Mesh(handGeo, material);
    handMesh.position.copy(handPos);
    handMesh.rotation.x = 0.22;
    handMesh.rotation.y = side * -0.24;
    handMesh.castShadow = true;
    handMesh.receiveShadow = true;
    armPivot.add(handMesh);

    return armPivot;
  };

  const leftArmPivot = createArm(-1);
  const rightArmPivot = createArm(1);

  // Seamless G1-continuous bent knees, chunky ceramic legs & flat-soled shoes
  const legRadius = 0.072;
  const thighShaftLen = 0.22;
  const shinShaftLen = 0.36;

  // Sample clean creamy-pearl ceramic tone from the center chest/robe of the real texture
  const thighGeo = trackGeo(new THREE.CapsuleGeometry(legRadius, thighShaftLen, 12, 24));
  remapGeometryUvs(thighGeo, 0.46, 0.54, 0.60, 0.70);

  const shinGeo = trackGeo(new THREE.CapsuleGeometry(legRadius, shinShaftLen, 12, 24));
  remapGeometryUvs(shinGeo, 0.46, 0.54, 0.62, 0.72);

  const shoeGeo = trackGeo(buildSculptedShoeGeometry());

  const kneeY = seatTopY + 0.044;
  const kneeZ = 0.405;
  const legOffsetX = 0.082;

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
    setSurfaceTexture: (texture: THREE.Texture) => {
      material.map = texture;
      material.emissiveMap = texture;
      material.needsUpdate = true;
    },
    dispose: () => {
      disposableGeometries.forEach((geo) => geo.dispose());
      material.dispose();
    },
  };
}
