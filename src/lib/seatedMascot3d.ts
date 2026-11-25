import * as THREE from 'three';
import { MASCOT_ASPECT } from './mascotTexture';

export interface SeatedMascotAssembly {
  root: THREE.Group;
  torsoGroup: THREE.Group;
  leftKneePivot: THREE.Group;
  rightKneePivot: THREE.Group;
  material: THREE.MeshStandardMaterial;
  setSurfaceTexture: (texture: THREE.Texture) => void;
  dispose: () => void;
}

/**
 * Exact normalized half-width silhouette profile [vNorm, radiusNorm]
 * measured directly from the real Miruo mascot artwork (y = 116..996).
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
  [0.515, 0.134],
  [0.537, 0.142],
  [0.560, 0.153],
  [0.582, 0.162],
  [0.604, 0.171],
  [0.626, 0.179],
  [0.648, 0.187],
  [0.671, 0.194],
  [0.693, 0.201],
  [0.715, 0.206],
  [0.737, 0.209],
  [0.760, 0.209],
  [0.782, 0.206],
  [0.804, 0.184],
  [0.826, 0.170],
  [0.848, 0.176],
  [0.871, 0.183],
  [0.893, 0.168],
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
 * resting against the backrest and draping smoothly over her folded thighs.
 */
function createSeatedTorsoGeometry(seatTopY: number, scaleH: number): THREE.BufferGeometry {
  const vSteps = 56;
  const radialSegs = 64;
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

    // Seated further back so her back meets the backrest cushion naturally
    const baseZ = -0.09 + uprightProgress * 0.035;
    const centerZ = baseZ + lapBlend * 0.16;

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

      if (visorY > 0 && cosPhi > 0.35) {
        const visorX = 1 - smoothstep(0.55, 0.82, Math.abs(sinPhi));
        const recess = 0.024 * scaleH * visorY * visorX * smoothstep(0.35, 0.65, cosPhi);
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
        wx *= 0.92;
      }

      positions.push(wx, wy, wz);

      let u: number;
      if (cosPhi >= 0) {
        u = 0.5 + (localX / scaleH) / MASCOT_ASPECT;
      } else {
        const backDepth = Math.abs(cosPhi);
        const rimU = 0.5 + Math.sign(sinPhi || 1) * rU * (0.95 - backDepth * 0.03);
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
 * Remaps UVs of a primitive geometry into a clean sub-rectangle of the Miruo texture
 * (used for thighs, lower legs, and rounded ceramic shoes).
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
 * Builds the oversized seated 3D Miruo mascot dominating the mini chair,
 * with seamless ball-jointed bent knees over the front cushion lip and
 * dangling legs/shoes slightly above the floor clear of all casters.
 */
export function buildSeatedMiruoMascot(seatTopY: number): SeatedMascotAssembly {
  const root = new THREE.Group();
  root.name = 'SeatedMiruoRoot';

  const torsoGroup = new THREE.Group();
  torsoGroup.name = 'SeatedMiruoTorso';
  root.add(torsoGroup);

  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.58,
    metalness: 0.02,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.24,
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

  // Matching radius R for thigh & shin ensures a seamless G1-continuous knee joint
  const legRadius = 0.068;
  const thighShaftLen = 0.22;
  const shinShaftLen = 0.36;

  // Sample clean creamy ceramic tone from the lower robe/leg surface
  const thighGeo = trackGeo(new THREE.CapsuleGeometry(legRadius, thighShaftLen, 12, 24));
  remapGeometryUvs(thighGeo, 0.37, 0.43, 0.83, 0.87);

  const shinGeo = trackGeo(new THREE.CapsuleGeometry(legRadius, shinShaftLen, 12, 24));
  remapGeometryUvs(shinGeo, 0.37, 0.43, 0.84, 0.88);

  const shoeGeo = trackGeo(new THREE.CapsuleGeometry(0.066, 0.078, 12, 22));
  remapGeometryUvs(shoeGeo, 0.35, 0.43, 0.955, 0.985);

  // Knee sits right at the front rounded lip of the cushion (seatFrontZ = 0.415)
  const kneeY = seatTopY + 0.044;
  const kneeZ = 0.405;
  const legOffsetX = 0.078;

  const createFoldedLeg = (side: -1 | 1): THREE.Group => {
    const x = side * legOffsetX;

    // Front sphere of thigh capsule is centered EXACTLY at (x, kneeY, kneeZ)
    const thighMesh = new THREE.Mesh(thighGeo, material);
    thighMesh.rotation.x = Math.PI / 2;
    thighMesh.position.set(x, kneeY, kneeZ - thighShaftLen * 0.5);
    thighMesh.castShadow = true;
    thighMesh.receiveShadow = true;
    torsoGroup.add(thighMesh);

    // Knee hinge pivot centered at the shared knee sphere (x, kneeY, kneeZ)
    const kneePivot = new THREE.Group();
    kneePivot.position.set(x, kneeY, kneeZ);
    root.add(kneePivot);

    // Top sphere of shin capsule is centered EXACTLY at (0, 0, 0) in kneePivot
    const shinMesh = new THREE.Mesh(shinGeo, material);
    shinMesh.position.set(0, -shinShaftLen * 0.5, 0);
    shinMesh.castShadow = true;
    shinMesh.receiveShadow = true;
    kneePivot.add(shinMesh);

    // Rounded ceramic shoe attached seamlessly at bottom of shin (bottom ~0.14 above y = 0)
    const shoeMesh = new THREE.Mesh(shoeGeo, material);
    shoeMesh.rotation.x = Math.PI / 2;
    shoeMesh.scale.set(1.02, 1.0, 0.84);
    shoeMesh.position.set(0, -shinShaftLen - 0.062, 0.03);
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
