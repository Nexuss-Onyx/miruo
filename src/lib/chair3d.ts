import * as THREE from 'three';

export type ChairFinish = 'grey' | 'blue';
export type StudioBackdrop = 'light' | 'dark';

export interface ChairMaterials {
  cushion: THREE.MeshPhysicalMaterial;
  base: THREE.MeshStandardMaterial;
  wheel: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
}

export interface ChairAssembly {
  root: THREE.Group;
  upperGroup: THREE.Group;
  materials: ChairMaterials;
  dispose: () => void;
}

function createRoundedRectShape(width: number, height: number, radius: number): THREE.Shape {
  const hw = width / 2;
  const hh = height / 2;
  const r = Math.min(radius, hw * 0.9, hh * 0.9);
  const shape = new THREE.Shape();

  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r);
  shape.lineTo(hw, hh - r);
  shape.quadraticCurveTo(hw, hh, hw - r, hh);
  shape.lineTo(-hw + r, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r);
  shape.lineTo(-hw, -hh + r);
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh);

  return shape;
}

export function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cx = size / 2;
    const cy = size / 2;
    const gradient = ctx.createRadialGradient(cx, cy, size * 0.05, cx, cy, size * 0.48);
    gradient.addColorStop(0, 'rgba(15, 23, 42, 0.34)');
    gradient.addColorStop(0.42, 'rgba(15, 23, 42, 0.16)');
    gradient.addColorStop(0.75, 'rgba(15, 23, 42, 0.04)');
    gradient.addColorStop(1, 'rgba(15, 23, 42, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Builds the compact mini-sized 3D isometric office chair matching the reference:
 * - Pillowed rounded-square seat cushion
 * - Compact rounded-rectangle mini backrest cushion
 * - Rear spine hinge bracket
 * - Short stepped pneumatic stem
 * - 5-spoke rounded star base with 5 chunky ball/drum casters sitting flush on y = 0
 */
export function buildMiniChair(initialFinish: ChairFinish = 'grey'): ChairAssembly {
  const root = new THREE.Group();
  root.name = 'MiniChairRoot';

  const cushionColor = initialFinish === 'grey' ? 0x5c6672 : 0x4895c9;

  const cushionMaterial = new THREE.MeshPhysicalMaterial({
    color: cushionColor,
    roughness: 0.62,
    metalness: 0.03,
    clearcoat: 0.08,
    clearcoatRoughness: 0.55,
    sheen: 0.25,
    sheenRoughness: 0.75,
    sheenColor: new THREE.Color(0xdbe4ee),
  });

  const baseMaterial = new THREE.MeshStandardMaterial({
    color: initialFinish === 'grey' ? 0x2b3138 : 0x434e58,
    roughness: 0.42,
    metalness: 0.12,
  });

  const wheelMaterial = new THREE.MeshStandardMaterial({
    color: initialFinish === 'grey' ? 0x22272d : 0x38424b,
    roughness: 0.34,
    metalness: 0.15,
  });

  const metalMaterial = new THREE.MeshStandardMaterial({
    color: 0x3b424a,
    roughness: 0.26,
    metalness: 0.62,
  });

  const disposableGeometries: THREE.BufferGeometry[] = [];
  const trackGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
    disposableGeometries.push(geo);
    return geo;
  };

  // Ground reference dimensions (in scene units, sitting flush at y = 0)
  const wheelRadius = 0.095;
  const legLength = 0.48;
  const hubY = 0.21;
  const stemHeight = 0.18;
  const seatBottomY = hubY + stemHeight;

  // 1. Central base hub
  const hubGeo = trackGeo(new THREE.CylinderGeometry(0.088, 0.098, 0.11, 32));
  const hubMesh = new THREE.Mesh(hubGeo, baseMaterial);
  hubMesh.position.y = hubY;
  hubMesh.castShadow = true;
  hubMesh.receiveShadow = true;
  root.add(hubMesh);

  // Smooth dome cap on top of hub
  const hubCapGeo = trackGeo(new THREE.SphereGeometry(0.088, 28, 16, 0, Math.PI * 2, 0, Math.PI / 2));
  const hubCapMesh = new THREE.Mesh(hubCapGeo, baseMaterial);
  hubCapMesh.position.y = hubY + 0.055;
  hubCapMesh.castShadow = true;
  root.add(hubCapMesh);

  // 2. Five rounded radial star legs + chunky caster wheels
  const legGeo = trackGeo(new THREE.CapsuleGeometry(0.054, legLength - 0.1, 10, 20));
  const socketGeo = trackGeo(new THREE.CylinderGeometry(0.054, 0.058, 0.05, 24));
  const stemPinGeo = trackGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.05, 16));
  const wheelGeo = trackGeo(new THREE.SphereGeometry(wheelRadius, 28, 22));
  const wheelBandGeo = trackGeo(new THREE.CylinderGeometry(wheelRadius * 0.96, wheelRadius * 0.96, 0.09, 28));

  for (let i = 0; i < 5; i += 1) {
    // Orient one spoke straight back (-Z) so front casters frame open space for seated feet
    const angle = (i * Math.PI * 2) / 5 - Math.PI / 2;
    const dirX = Math.cos(angle);
    const dirZ = Math.sin(angle);

    const legPivot = new THREE.Group();
    legPivot.rotation.y = -angle;

    // Angled capsule leg sloping slightly from hub down to wheel socket
    const legMesh = new THREE.Mesh(legGeo, baseMaterial);
    legMesh.rotation.z = Math.PI / 2 - 0.11;
    legMesh.position.set(legLength * 0.5, hubY - 0.022, 0);
    legMesh.castShadow = true;
    legMesh.receiveShadow = true;
    legPivot.add(legMesh);

    // Outer rounded leg tip socket
    const tipX = legLength - 0.02;
    const socketMesh = new THREE.Mesh(socketGeo, baseMaterial);
    socketMesh.position.set(tipX, wheelRadius * 2 + 0.012, 0);
    socketMesh.castShadow = true;
    socketMesh.receiveShadow = true;
    legPivot.add(socketMesh);

    // Short caster swivel pin
    const pinMesh = new THREE.Mesh(stemPinGeo, metalMaterial);
    pinMesh.position.set(tipX, wheelRadius * 1.72, 0);
    legPivot.add(pinMesh);

    // Chunky ball/drum caster resting flush on y = 0
    const wheelMesh = new THREE.Mesh(wheelGeo, wheelMaterial);
    wheelMesh.scale.set(1.0, 0.96, 1.0);
    wheelMesh.position.set(tipX, wheelRadius * 0.96, 0);
    wheelMesh.castShadow = true;
    wheelMesh.receiveShadow = true;
    legPivot.add(wheelMesh);

    const bandMesh = new THREE.Mesh(wheelBandGeo, wheelMaterial);
    bandMesh.rotation.x = Math.PI / 2;
    bandMesh.position.set(tipX, wheelRadius * 0.96, 0);
    bandMesh.castShadow = true;
    legPivot.add(bandMesh);

    // Ensure direction variables remain balanced in unused lint checks
    void dirX;
    void dirZ;
    root.add(legPivot);
  }

  // 3. Stepped short mini pneumatic column + bellows rings
  const lowerTubeGeo = trackGeo(new THREE.CylinderGeometry(0.064, 0.068, stemHeight * 0.72, 28));
  const lowerTubeMesh = new THREE.Mesh(lowerTubeGeo, baseMaterial);
  lowerTubeMesh.position.y = hubY + 0.055 + stemHeight * 0.36;
  lowerTubeMesh.castShadow = true;
  root.add(lowerTubeMesh);

  const upperGroup = new THREE.Group();
  upperGroup.name = 'MiniChairUpperGroup';
  upperGroup.position.set(0, seatBottomY, 0);
  root.add(upperGroup);

  const upperPistonGeo = trackGeo(new THREE.CylinderGeometry(0.048, 0.048, stemHeight * 0.45, 24));
  const upperPistonMesh = new THREE.Mesh(upperPistonGeo, metalMaterial);
  upperPistonMesh.position.y = -stemHeight * 0.14;
  upperPistonMesh.castShadow = true;
  upperGroup.add(upperPistonMesh);

  const ringGeo = trackGeo(new THREE.TorusGeometry(0.064, 0.011, 10, 28));
  for (let r = 0; r < 3; r += 1) {
    const ring = new THREE.Mesh(ringGeo, baseMaterial);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = hubY + 0.095 + r * 0.032;
    root.add(ring);
  }

  // 4. Pillowed rounded-square seat cushion (mini proportions)
  const seatShape = createRoundedRectShape(0.68, 0.64, 0.14);
  const seatGeo = trackGeo(
    new THREE.ExtrudeGeometry(seatShape, {
      depth: 0.11,
      steps: 1,
      curveSegments: 24,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.055,
      bevelSegments: 8,
    }),
  );
  seatGeo.center();
  const seatMesh = new THREE.Mesh(seatGeo, cushionMaterial);
  seatMesh.rotation.x = Math.PI / 2;
  const seatThickness = 0.23;
  const localSeatCenterY = seatThickness * 0.5 - 0.01;
  seatMesh.position.set(0, localSeatCenterY, 0.04);
  seatMesh.castShadow = true;
  seatMesh.receiveShadow = true;
  upperGroup.add(seatMesh);

  // Under-seat mounting plate
  const plateGeo = trackGeo(new THREE.CylinderGeometry(0.14, 0.11, 0.032, 24));
  const plateMesh = new THREE.Mesh(plateGeo, baseMaterial);
  plateMesh.position.set(0, 0.008, 0);
  upperGroup.add(plateMesh);

  // 5. Rear spine hinge bracket connecting seat to mini backrest
  const hingeBracketGeo = trackGeo(new THREE.BoxGeometry(0.17, 0.06, 0.14));
  const hingeBracketMesh = new THREE.Mesh(hingeBracketGeo, baseMaterial);
  hingeBracketMesh.position.set(0, localSeatCenterY + 0.035, -0.34);
  hingeBracketMesh.rotation.x = 0.16;
  hingeBracketMesh.castShadow = true;
  upperGroup.add(hingeBracketMesh);

  const hingePinGeo = trackGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.2, 18));
  const hingePinMesh = new THREE.Mesh(hingePinGeo, metalMaterial);
  hingePinMesh.rotation.z = Math.PI / 2;
  hingePinMesh.position.set(0, localSeatCenterY + 0.052, -0.35);
  upperGroup.add(hingePinMesh);

  // 6. Compact mini rounded-rectangle backrest cushion
  const backShape = createRoundedRectShape(0.64, 0.48, 0.14);
  const backGeo = trackGeo(
    new THREE.ExtrudeGeometry(backShape, {
      depth: 0.095,
      steps: 1,
      curveSegments: 24,
      bevelEnabled: true,
      bevelThickness: 0.055,
      bevelSize: 0.05,
      bevelSegments: 8,
    }),
  );
  backGeo.center();
  const backMesh = new THREE.Mesh(backGeo, cushionMaterial);
  backMesh.position.set(0, localSeatCenterY + 0.4, -0.365);
  backMesh.rotation.x = -0.14;
  backMesh.castShadow = true;
  backMesh.receiveShadow = true;
  upperGroup.add(backMesh);

  return {
    root,
    upperGroup,
    materials: {
      cushion: cushionMaterial,
      base: baseMaterial,
      wheel: wheelMaterial,
      metal: metalMaterial,
    },
    dispose: () => {
      disposableGeometries.forEach((geo) => geo.dispose());
      cushionMaterial.dispose();
      baseMaterial.dispose();
      wheelMaterial.dispose();
      metalMaterial.dispose();
    },
  };
}

export function applyChairFinish(materials: ChairMaterials, finish: ChairFinish) {
  if (finish === 'grey') {
    materials.cushion.color.setHex(0x5c6672);
    materials.cushion.sheenColor.setHex(0xdbe4ee);
    materials.base.color.setHex(0x2b3138);
    materials.wheel.color.setHex(0x22272d);
  } else {
    materials.cushion.color.setHex(0x4895c9);
    materials.cushion.sheenColor.setHex(0xcbe8fb);
    materials.base.color.setHex(0x434e58);
    materials.wheel.color.setHex(0x38424b);
  }
}
