import * as THREE from 'three';

export interface MascotAssembly {
  root: THREE.Group;
  dispose: () => void;
}

/**
 * Builds the 3D sculpted MIRUO ceramic figurine resting flush on y = 0,
 * facing +Z:
 * - Oversized creamy-pearl ceramic hood with straight brow overhang & curved chin rim
 * - Recessed dark hood cavity and warm-ivory inner face with dark oval eyes
 * - Smooth tapered neck and A-line tunic robe
 * - Soft hanging arms and rounded shoes on y = 0
 */
export function buildMiruoMascot3D(): MascotAssembly {
  const root = new THREE.Group();
  root.name = 'MiruoMascotRoot';

  const ceramicMaterial = new THREE.MeshPhysicalMaterial({
    color: 0xf2ece1,
    roughness: 0.46,
    metalness: 0.02,
    clearcoat: 0.16,
    clearcoatRoughness: 0.42,
    side: THREE.DoubleSide,
  });

  const cavityMaterial = new THREE.MeshStandardMaterial({
    color: 0x241a14,
    roughness: 0.88,
    metalness: 0.0,
  });

  const faceMaterial = new THREE.MeshStandardMaterial({
    color: 0xead4be,
    roughness: 0.68,
    metalness: 0.0,
  });

  const eyeMaterial = new THREE.MeshStandardMaterial({
    color: 0x161210,
    roughness: 0.22,
    metalness: 0.05,
  });

  const disposableGeometries: THREE.BufferGeometry[] = [];
  const trackGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
    disposableGeometries.push(geo);
    return geo;
  };

  // 1. Two rounded feet & legs resting flush on y = 0
  const shoeGeo = trackGeo(new THREE.CapsuleGeometry(0.048, 0.052, 8, 18));
  const legGeo = trackGeo(new THREE.CylinderGeometry(0.054, 0.052, 0.16, 24));

  for (const side of [-1, 1]) {
    const x = side * 0.066;

    const shoe = new THREE.Mesh(shoeGeo, ceramicMaterial);
    shoe.rotation.x = Math.PI / 2;
    shoe.scale.set(1.06, 1.0, 0.82);
    shoe.position.set(x, 0.04, 0.015);
    shoe.castShadow = true;
    shoe.receiveShadow = true;
    root.add(shoe);

    const leg = new THREE.Mesh(legGeo, ceramicMaterial);
    leg.position.set(x, 0.115, -0.004);
    leg.castShadow = true;
    leg.receiveShadow = true;
    root.add(leg);
  }

  // 2. Smooth A-line robe & tapered neck (LatheGeometry)
  const bodyPoints = [
    new THREE.Vector2(0.001, 0.165),
    new THREE.Vector2(0.165, 0.165),
    new THREE.Vector2(0.194, 0.175),
    new THREE.Vector2(0.196, 0.198),
    new THREE.Vector2(0.168, 0.32),
    new THREE.Vector2(0.136, 0.46),
    new THREE.Vector2(0.122, 0.56),
    new THREE.Vector2(0.138, 0.64),
    new THREE.Vector2(0.188, 0.72),
    new THREE.Vector2(0.15, 0.76),
    new THREE.Vector2(0.001, 0.76),
  ];
  const bodyGeo = trackGeo(new THREE.LatheGeometry(bodyPoints, 48));
  const bodyMesh = new THREE.Mesh(bodyGeo, ceramicMaterial);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  root.add(bodyMesh);

  // 3. Soft hanging arms angled slightly outward along the robe
  const armGeo = trackGeo(new THREE.CapsuleGeometry(0.034, 0.19, 10, 18));
  for (const side of [-1, 1]) {
    const arm = new THREE.Mesh(armGeo, ceramicMaterial);
    arm.position.set(side * 0.178, 0.37, 0.012);
    arm.rotation.z = side * 0.21;
    arm.rotation.x = -0.06;
    arm.castShadow = true;
    arm.receiveShadow = true;
    root.add(arm);
  }

  // 4. Oversized spherical ceramic hood with recessed visor opening
  const headCenterY = 0.84;
  const hoodRadius = 0.244;

  // Upper crown dome forming the crisp straight brow overhang
  const crownGeo = trackGeo(
    new THREE.SphereGeometry(hoodRadius, 48, 28, 0, Math.PI * 2, 0, Math.PI * 0.5),
  );
  const crownMesh = new THREE.Mesh(crownGeo, ceramicMaterial);
  crownMesh.position.set(0, headCenterY, 0);
  crownMesh.rotation.x = 0.03;
  crownMesh.castShadow = true;
  crownMesh.receiveShadow = true;
  root.add(crownMesh);

  // Rear & side cowl wrapping around the back and temples
  const cowlGeo = trackGeo(
    new THREE.SphereGeometry(
      hoodRadius,
      48,
      28,
      Math.PI * 0.75,
      Math.PI * 1.5,
      Math.PI * 0.46,
      Math.PI * 0.54,
    ),
  );
  const cowlMesh = new THREE.Mesh(cowlGeo, ceramicMaterial);
  cowlMesh.position.set(0, headCenterY, 0);
  cowlMesh.castShadow = true;
  cowlMesh.receiveShadow = true;
  root.add(cowlMesh);

  // Lower front chin/collar rim curving neatly beneath the visor opening
  const chinGeo = trackGeo(
    new THREE.SphereGeometry(
      hoodRadius,
      36,
      20,
      Math.PI * 0.2,
      Math.PI * 0.6,
      Math.PI * 0.69,
      Math.PI * 0.31,
    ),
  );
  const chinMesh = new THREE.Mesh(chinGeo, ceramicMaterial);
  chinMesh.position.set(0, headCenterY, 0);
  chinMesh.castShadow = true;
  chinMesh.receiveShadow = true;
  root.add(chinMesh);

  // 5. Recessed dark hood cavity backing & warm-ivory inner face
  const cavityGeo = trackGeo(new THREE.SphereGeometry(0.222, 36, 24));
  const cavityMesh = new THREE.Mesh(cavityGeo, cavityMaterial);
  cavityMesh.position.set(0, headCenterY - 0.015, -0.008);
  root.add(cavityMesh);

  const faceGeo = trackGeo(new THREE.SphereGeometry(0.186, 36, 28));
  const faceMesh = new THREE.Mesh(faceGeo, faceMaterial);
  faceMesh.scale.set(1.0, 0.94, 0.92);
  faceMesh.position.set(0, headCenterY - 0.025, 0.048);
  faceMesh.receiveShadow = true;
  root.add(faceMesh);

  // 6. Dark oval eyes tucked beneath the straight brow overhang
  const eyeGeo = trackGeo(new THREE.CapsuleGeometry(0.021, 0.032, 8, 16));
  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(eyeGeo, eyeMaterial);
    eye.position.set(side * 0.072, headCenterY - 0.018, 0.205);
    eye.scale.set(1.0, 1.0, 0.65);
    root.add(eye);
  }

  return {
    root,
    dispose: () => {
      disposableGeometries.forEach((geo) => geo.dispose());
      ceramicMaterial.dispose();
      cavityMaterial.dispose();
      faceMaterial.dispose();
      eyeMaterial.dispose();
    },
  };
}
