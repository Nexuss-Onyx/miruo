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
  [0.893, 0.164],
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
 * scaled to dominate the mini chair with recessed face visor depth and seamless ceramic
 * front-projected UVs.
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

    // Gentle forward curve at the hips so the robe drapes naturally over the cushion
    // without pinching or creasing across the torso
    const lapBlend = smoothstep(0.60, 0.893, v);
    const uprightProgress = Math.min(1, (v - vStart) / (0.78 - vStart));

    const uprightY = seatTopY + (1 - uprightProgress) * (0.76 * scaleH) + 0.06 * scaleH;
    const lapY = seatTopY + 0.032 * scaleH;
    const centerY = uprightY * (1 - lapBlend) + lapY * lapBlend;

    const baseZ = -0.02 + uprightProgress * 0.03;
    const centerZ = baseZ + lapBlend * 0.14;

    const pitchForward = lapBlend * 0.36;
    const cosP = Math.cos(pitchForward);
    const sinP = Math.sin(pitchForward);

    // Visor face opening vertical factor (for subtle real 3D brow overhang recess)
    const visorY = smoothstep(0.325, 0.352, v) * (1 - smoothstep(0.415, 0.445, v));

    // Rim u coordinate in normalized texture width for solid ceramic back wrap
    const rU = Math.min(0.49, (r / scaleH) / MASCOT_ASPECT);

    for (let ix = 0; ix <= radialSegs; ix += 1) {
      const phi = (ix / radialSegs) * Math.PI * 2;
      const sinPhi = Math.sin(phi); // X axis (0 = front/back, +1 = right, -1 = left)
      const cosPhi = Math.cos(phi); // Z axis (+1 = front +Z, -1 = back -Z)

      // Spherical oversized hood, gently contoured torso
      const depthScale = v < 0.46 ? 0.96 : 0.78;
      let localX = r * sinPhi;
      let localZ = r * depthScale * cosPhi;

      // Subtle 3D recess inside the hood visor opening on front hemisphere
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

      // Keep seated robe hem resting cleanly on the cushion surface
      if (lapBlend > 0.25 && wy < seatTopY + 0.004) {
        wy = seatTopY + 0.004;
      }

      if (iy === vSteps) {
        wx *= 0.92;
      }

      positions.push(wx, wy, wz);

      // UV projection: exact front artwork on front hemisphere, clean ceramic rim wrap on back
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

  // Close crown top cap cleanly
  const topCenterIdx = positions.length / 3;
  positions.push(0, seatTopY + 0.76 * scaleH + 0.062 * scaleH, -0.02);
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
 * with folded legs emerging cleanly beneath the robe hem over the cushion lip
 * and dangling shoes slightly above the floor.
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

  // Folded thighs tucked smoothly under the robe lap out to the front cushion lip
  const thighGeo = trackGeo(new THREE.CapsuleGeometry(0.062, 0.18, 10, 20));
  remapGeometryUvs(thighGeo, 0.34, 0.44, 0.90, 0.94);

  const shinGeo = trackGeo(new THREE.CapsuleGeometry(0.06, 0.34, 10, 22));
  remapGeometryUvs(shinGeo, 0.34, 0.44, 0.905, 0.955);

  const shoeGeo = trackGeo(new THREE.CapsuleGeometry(0.062, 0.08, 10, 20));
  remapGeometryUvs(shoeGeo, 0.33, 0.45, 0.955, 0.992);

  const kneeY = seatTopY + 0.036;
  const kneeZ = 0.385;
  const legOffsetX = 0.082;

  const createFoldedLeg = (side: -1 | 1): THREE.Group => {
    const x = side * legOffsetX;

    // Horizontal thigh concealed seamlessly under robe lap and bending into knee
    const thighMesh = new THREE.Mesh(thighGeo, material);
    thighMesh.rotation.x = Math.PI / 2;
    thighMesh.position.set(x, kneeY, 0.26);
    thighMesh.castShadow = true;
    thighMesh.receiveShadow = true;
    torsoGroup.add(thighMesh);

    // Knee hinge pivot right at the front lip of the seat cushion
    const kneePivot = new THREE.Group();
    kneePivot.position.set(x, kneeY, kneeZ);
    root.add(kneePivot);

    // Chunky dangling shin hanging down from knee (shoes rest slightly above floor y = 0)
    const shinMesh = new THREE.Mesh(shinGeo, material);
    shinMesh.position.set(0, -0.22, 0.008);
    shinMesh.castShadow = true;
    shinMesh.receiveShadow = true;
    kneePivot.add(shinMesh);

    // Rounded ceramic shoe pointing slightly forward (+Z)
    const shoeMesh = new THREE.Mesh(shoeGeo, material);
    shoeMesh.rotation.x = Math.PI / 2;
    shoeMesh.scale.set(1.04, 1.0, 0.85);
    shoeMesh.position.set(0, -0.435, 0.036);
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
