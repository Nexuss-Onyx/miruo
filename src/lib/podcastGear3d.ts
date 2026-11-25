import * as THREE from 'three';

export interface PodcastGearAssembly {
  root: THREE.Group;
  dispose: () => void;
}

/**
 * Generates a subtle procedural mesh-grille bump texture for the condenser mic head.
 */
function createMicGrilleBumpTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#404040';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#e5e5e5';
    const step = 8;
    for (let y = 0; y < size; y += step) {
      for (let x = 0; x < size; x += step) {
        const offset = (y / step) % 2 === 0 ? 0 : step / 2;
        ctx.beginPath();
        ctx.arc((x + offset) % size, y + step / 2, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 3);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Builds the 3D podcast environment props on and around the discussion table
 * (in table-local coordinates where tabletop surface is y = 0.92 and footprint
 * spans [-0.635, +0.635]):
 * - Desktop condenser mic on weighted stand + U-yoke for Miruo
 * - Dual articulated boom-arm broadcast mics (SM7B style) clamped to left & right sides
 * - Compact tilted audio interface / podcast mixer with faders, knobs, and cables
 * - Matte-black studio over-ear headphones resting on the tabletop corner
 * - Warm ceramic coffee mug on a coaster
 */
export function buildPodcastTableGear(tableTopY = 0.92): PodcastGearAssembly {
  const root = new THREE.Group();
  root.name = 'PodcastTableGearRoot';

  const disposableGeometries: THREE.BufferGeometry[] = [];
  const disposableMaterials: THREE.Material[] = [];
  const disposableTextures: THREE.Texture[] = [];

  const trackGeo = <T extends THREE.BufferGeometry>(geo: T): T => {
    disposableGeometries.push(geo);
    return geo;
  };
  const trackMat = <T extends THREE.Material>(mat: T): T => {
    disposableMaterials.push(mat);
    return mat;
  };

  const grilleBump = createMicGrilleBumpTexture();
  disposableTextures.push(grilleBump);

  // Shared PBR studio materials
  const matteBlackMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x1b1d22,
      roughness: 0.42,
      metalness: 0.36,
    }),
  );
  const darkMetalMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x262930,
      roughness: 0.34,
      metalness: 0.58,
    }),
  );
  const silverChromeMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xc4cad2,
      roughness: 0.24,
      metalness: 0.82,
    }),
  );
  const grilleMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x181a1f,
      roughness: 0.44,
      metalness: 0.56,
      bumpMap: grilleBump,
      bumpScale: 0.008,
    }),
  );
  const foamMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x202227,
      roughness: 0.92,
      metalness: 0.02,
    }),
  );
  const cableMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x141518,
      roughness: 0.65,
      metalness: 0.1,
    }),
  );
  const greenLedMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x22c55e,
      emissive: 0x22c55e,
      emissiveIntensity: 1.4,
      roughness: 0.25,
    }),
  );
  const amberLedMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      emissive: 0xf59e0b,
      emissiveIntensity: 1.1,
      roughness: 0.25,
    }),
  );

  // Helper: creates a straight cylindrical strut/rod between two 3D points
  const addStrutBetween = (
    parent: THREE.Object3D,
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    radius: number,
    mat: THREE.Material,
  ) => {
    const dir = new THREE.Vector3().subVectors(p1, p0);
    const len = dir.length();
    if (len < 1e-4) return;
    const geo = trackGeo(new THREE.CylinderGeometry(radius, radius, len, 12));
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(p0).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
  };

  // =========================================================================
  // 1. Desktop Condenser Podcast Mic on Weighted Stand (for Miruo)
  // =========================================================================
  const deskMic = new THREE.Group();
  deskMic.position.set(-0.20, tableTopY, -0.33);
  deskMic.rotation.y = -0.22; // angled subtly toward Miruo
  root.add(deskMic);

  // Weighted disc base + beveled collar
  const baseDiscGeo = trackGeo(new THREE.CylinderGeometry(0.096, 0.104, 0.018, 28));
  const baseDisc = new THREE.Mesh(baseDiscGeo, matteBlackMat);
  baseDisc.position.y = 0.009;
  baseDisc.castShadow = true;
  baseDisc.receiveShadow = true;
  deskMic.add(baseDisc);

  const collarGeo = trackGeo(new THREE.CylinderGeometry(0.032, 0.052, 0.016, 24));
  const collar = new THREE.Mesh(collarGeo, darkMetalMat);
  collar.position.y = 0.024;
  collar.castShadow = true;
  deskMic.add(collar);

  // Pedestal stem
  const stemGeo = trackGeo(new THREE.CylinderGeometry(0.019, 0.021, 0.052, 20));
  const stem = new THREE.Mesh(stemGeo, matteBlackMat);
  stem.position.y = 0.054;
  stem.castShadow = true;
  deskMic.add(stem);

  // U-shaped yoke bracket
  const yokeWidth = 0.122;
  const yokeBaseGeo = trackGeo(new THREE.BoxGeometry(yokeWidth + 0.016, 0.012, 0.02));
  const yokeBase = new THREE.Mesh(yokeBaseGeo, darkMetalMat);
  yokeBase.position.y = 0.084;
  yokeBase.castShadow = true;
  deskMic.add(yokeBase);

  const yokeArmGeo = trackGeo(new THREE.BoxGeometry(0.012, 0.128, 0.02));
  const knobScrewGeo = trackGeo(new THREE.CylinderGeometry(0.014, 0.014, 0.014, 18));
  for (const s of [-1, 1] as const) {
    const arm = new THREE.Mesh(yokeArmGeo, darkMetalMat);
    arm.position.set(s * (yokeWidth * 0.5 + 0.002), 0.146, 0);
    arm.castShadow = true;
    deskMic.add(arm);

    const screw = new THREE.Mesh(knobScrewGeo, matteBlackMat);
    screw.rotation.z = Math.PI / 2;
    screw.position.set(s * (yokeWidth * 0.5 + 0.014), 0.202, 0);
    screw.castShadow = true;
    deskMic.add(screw);
  }

  // Tilted cylindrical condenser capsule + mesh grille top + front knobs & LED
  const micCapsulePivot = new THREE.Group();
  micCapsulePivot.position.set(0, 0.202, 0);
  micCapsulePivot.rotation.x = 0.24; // tilted back toward Miruo (-Z)
  deskMic.add(micCapsulePivot);

  const micBodyGeo = trackGeo(new THREE.CylinderGeometry(0.044, 0.044, 0.116, 26));
  const micBody = new THREE.Mesh(micBodyGeo, matteBlackMat);
  micBody.position.y = -0.022;
  micBody.castShadow = true;
  micBody.receiveShadow = true;
  micCapsulePivot.add(micBody);

  const micBottomCapGeo = trackGeo(
    new THREE.SphereGeometry(0.044, 24, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2),
  );
  const micBottomCap = new THREE.Mesh(micBottomCapGeo, matteBlackMat);
  micBottomCap.scale.set(1, 0.35, 1);
  micBottomCap.position.y = -0.08;
  micCapsulePivot.add(micBottomCap);

  const micRimGeo = trackGeo(new THREE.CylinderGeometry(0.045, 0.045, 0.007, 26));
  const micRim = new THREE.Mesh(micRimGeo, darkMetalMat);
  micRim.position.y = 0.038;
  micCapsulePivot.add(micRim);

  const micGrilleGeo = trackGeo(new THREE.CylinderGeometry(0.0435, 0.044, 0.068, 26));
  const micGrille = new THREE.Mesh(micGrilleGeo, grilleMat);
  micGrille.position.y = 0.075;
  micGrille.castShadow = true;
  micCapsulePivot.add(micGrille);

  const micDomeGeo = trackGeo(
    new THREE.SphereGeometry(0.0435, 24, 14, 0, Math.PI * 2, 0, Math.PI / 2),
  );
  const micDome = new THREE.Mesh(micDomeGeo, grilleMat);
  micDome.scale.set(1, 0.72, 1);
  micDome.position.y = 0.109;
  micDome.castShadow = true;
  micCapsulePivot.add(micDome);

  // Two rotary front knobs + emerald status LED on upper knob (facing Miruo / -Z)
  const frontKnobGeo = trackGeo(new THREE.CylinderGeometry(0.015, 0.016, 0.012, 20));
  for (const ky of [0.004, -0.044]) {
    const k = new THREE.Mesh(frontKnobGeo, darkMetalMat);
    k.rotation.x = Math.PI / 2;
    k.position.set(0, ky, -0.046);
    micCapsulePivot.add(k);
  }
  const ledGeo = trackGeo(new THREE.SphereGeometry(0.0038, 10, 10));
  const micLed = new THREE.Mesh(ledGeo, greenLedMat);
  micLed.position.set(-0.006, 0.004, -0.053);
  micCapsulePivot.add(micLed);

  // =========================================================================
  // 2. Dual Articulated Scissor Boom-Arm Broadcast Mics (SM7B style)
  // =========================================================================
  const clampPlateGeo = trackGeo(new THREE.BoxGeometry(0.075, 0.018, 0.075));
  const clampSpineGeo = trackGeo(new THREE.BoxGeometry(0.018, 0.18, 0.068));
  const boomHubGeo = trackGeo(new THREE.CylinderGeometry(0.022, 0.025, 0.036, 18));
  const jointPinGeo = trackGeo(new THREE.CylinderGeometry(0.015, 0.015, 0.036, 16));
  const sm7bBodyGeo = trackGeo(new THREE.CylinderGeometry(0.033, 0.033, 0.118, 24));
  const sm7bFoamGeo = trackGeo(new THREE.CylinderGeometry(0.038, 0.037, 0.098, 24));
  const sm7bFoamTipGeo = trackGeo(
    new THREE.SphereGeometry(0.038, 22, 14, 0, Math.PI * 2, 0, Math.PI / 2),
  );
  const xlrBarrelGeo = trackGeo(new THREE.CylinderGeometry(0.011, 0.011, 0.068, 16));
  const dropRodGeo = trackGeo(new THREE.CylinderGeometry(0.008, 0.008, 0.09, 14));

  for (const side of [-1, 1] as const) {
    const boomGroup = new THREE.Group();
    root.add(boomGroup);

    const clampX = side * 0.565;
    const clampZ = -0.28;

    // Desk C-clamp gripping the outer tabletop edge
    const upperJaw = new THREE.Mesh(clampPlateGeo, matteBlackMat);
    upperJaw.position.set(clampX, tableTopY + 0.009, clampZ);
    upperJaw.castShadow = true;
    boomGroup.add(upperJaw);

    const lowerJaw = new THREE.Mesh(clampPlateGeo, matteBlackMat);
    lowerJaw.position.set(clampX, tableTopY - 0.16, clampZ);
    boomGroup.add(lowerJaw);

    const spine = new THREE.Mesh(clampSpineGeo, matteBlackMat);
    spine.position.set(side * 0.635, tableTopY - 0.075, clampZ);
    spine.castShadow = true;
    boomGroup.add(spine);

    const boomBase = new THREE.Mesh(boomHubGeo, darkMetalMat);
    boomBase.position.set(clampX, tableTopY + 0.036, clampZ);
    boomBase.castShadow = true;
    boomGroup.add(boomBase);

    // Dual-rod scissor arm joints: anchor -> elbow -> head mount
    const pAnchor = new THREE.Vector3(clampX, tableTopY + 0.052, clampZ);
    const pElbow = new THREE.Vector3(side * 0.65, tableTopY + 0.44, -0.13);
    const pTip = new THREE.Vector3(side * 0.54, tableTopY + 0.34, 0.07);

    for (const offset of [-0.014, 0.014]) {
      const offVec = new THREE.Vector3(0, offset, offset * 0.5);
      addStrutBetween(
        boomGroup,
        pAnchor.clone().add(offVec),
        pElbow.clone().add(offVec),
        0.0075,
        matteBlackMat,
      );
      addStrutBetween(
        boomGroup,
        pElbow.clone().add(offVec),
        pTip.clone().add(offVec),
        0.0075,
        matteBlackMat,
      );
    }

    // Metallic pivot pins at anchor, elbow, and tip
    for (const pt of [pAnchor, pElbow, pTip]) {
      const pin = new THREE.Mesh(jointPinGeo, silverChromeMat);
      pin.rotation.x = Math.PI / 2;
      pin.position.copy(pt);
      boomGroup.add(pin);
    }

    // Hanging SM7B broadcast mic assembly pointing outward toward each guest chair
    const micDrop = new THREE.Group();
    micDrop.position.copy(pTip);
    boomGroup.add(micDrop);

    const dropRod = new THREE.Mesh(dropRodGeo, silverChromeMat);
    dropRod.position.y = -0.048;
    dropRod.castShadow = true;
    micDrop.add(dropRod);

    const xlr = new THREE.Mesh(xlrBarrelGeo, silverChromeMat);
    xlr.position.set(-side * 0.018, -0.052, -0.014);
    xlr.castShadow = true;
    micDrop.add(xlr);

    // Yoke hanging below drop rod
    const smYokeBar = new THREE.Mesh(
      trackGeo(new THREE.BoxGeometry(0.088, 0.01, 0.016)),
      darkMetalMat,
    );
    smYokeBar.position.y = -0.095;
    smYokeBar.rotation.y = Math.PI / 2;
    micDrop.add(smYokeBar);

    const smYokeSideGeo = trackGeo(new THREE.BoxGeometry(0.01, 0.068, 0.016));
    for (const s of [-1, 1]) {
      const ys = new THREE.Mesh(smYokeSideGeo, darkMetalMat);
      ys.position.set(0, -0.128, s * 0.042);
      micDrop.add(ys);
    }

    // Capsule pointed slightly upward and toward the guest chair (+side * X)
    const capsuleGroup = new THREE.Group();
    capsuleGroup.position.set(0, -0.158, 0);
    capsuleGroup.rotation.y = side === -1 ? Math.PI : 0; // +X points toward right chair when side=1, -X when side=-1
    capsuleGroup.rotation.z = 0.18; // subtle upward tilt toward speaker
    micDrop.add(capsuleGroup);

    const body = new THREE.Mesh(sm7bBodyGeo, matteBlackMat);
    body.rotation.z = Math.PI / 2;
    body.position.x = -0.022;
    body.castShadow = true;
    capsuleGroup.add(body);

    const foam = new THREE.Mesh(sm7bFoamGeo, foamMat);
    foam.rotation.z = Math.PI / 2;
    foam.position.x = 0.072;
    foam.castShadow = true;
    capsuleGroup.add(foam);

    const foamTip = new THREE.Mesh(sm7bFoamTipGeo, foamMat);
    foamTip.rotation.z = -Math.PI / 2;
    foamTip.position.x = 0.121;
    foamTip.castShadow = true;
    capsuleGroup.add(foamTip);

    // Looped black XLR mic cable between connector and rear of mic
    const cableCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-side * 0.018, -0.082, -0.014),
      new THREE.Vector3(-side * 0.075, -0.14, -0.032),
      new THREE.Vector3(-side * 0.082, -0.175, 0),
    ]);
    const cableGeo = trackGeo(new THREE.TubeGeometry(cableCurve, 14, 0.0045, 8, false));
    const cableMesh = new THREE.Mesh(cableGeo, cableMat);
    micDrop.add(cableMesh);
  }

  // =========================================================================
  // 3. Compact Podcast Audio Interface / Mixer Console + Tabletop Cable
  // =========================================================================
  const mixer = new THREE.Group();
  mixer.position.set(0.05, tableTopY, 0.16);
  mixer.rotation.y = -0.08;
  root.add(mixer);

  const mixerBodyGeo = trackGeo(new THREE.BoxGeometry(0.31, 0.044, 0.21));
  const mixerBody = new THREE.Mesh(mixerBodyGeo, matteBlackMat);
  mixerBody.position.y = 0.022;
  mixerBody.rotation.x = 0.11; // subtle ergonomic tilt
  mixerBody.castShadow = true;
  mixerBody.receiveShadow = true;
  mixer.add(mixerBody);

  // Subtle recessed control deck + 4 faders + 3 rotary dials + status LEDs
  const deck = new THREE.Group();
  deck.position.y = 0.044;
  deck.rotation.x = 0.11;
  mixer.add(deck);

  const faderTrackGeo = trackGeo(new THREE.BoxGeometry(0.009, 0.004, 0.095));
  const faderCapGeo = trackGeo(new THREE.BoxGeometry(0.022, 0.014, 0.018));
  const faderOffsets = [-0.018, 0.016, -0.006, 0.022];
  for (let i = 0; i < 4; i += 1) {
    const fx = -0.105 + i * 0.046;
    const track = new THREE.Mesh(faderTrackGeo, cableMat);
    track.position.set(fx, 0.002, 0.026);
    deck.add(track);

    const cap = new THREE.Mesh(faderCapGeo, silverChromeMat);
    cap.position.set(fx, 0.008, 0.026 + faderOffsets[i]);
    deck.add(cap);
  }

  const dialGeo = trackGeo(new THREE.CylinderGeometry(0.013, 0.014, 0.012, 16));
  for (let i = 0; i < 3; i += 1) {
    const dx = 0.072 + (i % 2) * 0.042;
    const dz = -0.042 + Math.floor(i / 2) * 0.048;
    const dial = new THREE.Mesh(dialGeo, darkMetalMat);
    dial.position.set(dx, 0.006, dz);
    deck.add(dial);
  }

  // Subtle glowing podcast channel status dots
  const statusDotGeo = trackGeo(new THREE.SphereGeometry(0.0042, 8, 8));
  for (let i = 0; i < 3; i += 1) {
    const dot = new THREE.Mesh(statusDotGeo, i === 2 ? amberLedMat : greenLedMat);
    dot.position.set(-0.105 + i * 0.046, 0.004, -0.056);
    deck.add(dot);
  }

  // Routed tabletop audio cable connecting mixer rear to Miruo's desktop mic
  const tableCableCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.02, tableTopY + 0.012, 0.055),
    new THREE.Vector3(-0.08, tableTopY + 0.005, -0.09),
    new THREE.Vector3(-0.18, tableTopY + 0.005, -0.24),
    new THREE.Vector3(-0.20, tableTopY + 0.018, -0.32),
  ]);
  const tableCableGeo = trackGeo(new THREE.TubeGeometry(tableCableCurve, 20, 0.005, 8, false));
  const tableCable = new THREE.Mesh(tableCableGeo, cableMat);
  tableCable.castShadow = true;
  root.add(tableCable);

  // =========================================================================
  // 4. Studio Over-Ear Headphones Resting on Right Tabletop Corner
  // =========================================================================
  const headphones = new THREE.Group();
  headphones.position.set(0.37, tableTopY, 0.25);
  headphones.rotation.y = 0.56;
  root.add(headphones);

  const headbandGeo = trackGeo(new THREE.TorusGeometry(0.088, 0.011, 12, 26, Math.PI));
  const headband = new THREE.Mesh(headbandGeo, matteBlackMat);
  headband.rotation.x = -Math.PI / 2;
  headband.position.set(0, 0.048, 0.012);
  headband.castShadow = true;
  headphones.add(headband);

  const cupOuterGeo = trackGeo(new THREE.CylinderGeometry(0.046, 0.048, 0.024, 24));
  const cupPadGeo = trackGeo(new THREE.TorusGeometry(0.036, 0.014, 12, 24));
  for (const s of [-1, 1] as const) {
    const cup = new THREE.Mesh(cupOuterGeo, darkMetalMat);
    cup.rotation.z = Math.PI / 2;
    cup.position.set(s * 0.088, 0.05, 0.012);
    cup.castShadow = true;
    headphones.add(cup);

    const pad = new THREE.Mesh(cupPadGeo, foamMat);
    pad.rotation.y = Math.PI / 2;
    pad.position.set(s * 0.072, 0.05, 0.012);
    headphones.add(pad);
  }

  // =========================================================================
  // 5. Minimalist Ceramic Podcast Mug on Coaster (Left Tabletop Corner)
  // =========================================================================
  const mugMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: 0xe2d8c7,
      roughness: 0.44,
      clearcoat: 0.22,
      clearcoatRoughness: 0.32,
    }),
  );
  const coffeeMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0x261810,
      roughness: 0.18,
      metalness: 0.05,
    }),
  );

  const mugGroup = new THREE.Group();
  mugGroup.position.set(-0.38, tableTopY, 0.23);
  root.add(mugGroup);

  const coasterGeo = trackGeo(new THREE.CylinderGeometry(0.074, 0.076, 0.008, 24));
  const coaster = new THREE.Mesh(coasterGeo, darkMetalMat);
  coaster.position.y = 0.004;
  coaster.receiveShadow = true;
  mugGroup.add(coaster);

  const mugBodyGeo = trackGeo(new THREE.CylinderGeometry(0.052, 0.048, 0.098, 24));
  const mugBody = new THREE.Mesh(mugBodyGeo, mugMat);
  mugBody.position.y = 0.057;
  mugBody.castShadow = true;
  mugBody.receiveShadow = true;
  mugGroup.add(mugBody);

  const mugCoffeeGeo = trackGeo(new THREE.CircleGeometry(0.045, 22));
  const mugCoffee = new THREE.Mesh(mugCoffeeGeo, coffeeMat);
  mugCoffee.rotation.x = -Math.PI / 2;
  mugCoffee.position.y = 0.1065;
  mugGroup.add(mugCoffee);

  const mugHandleGeo = trackGeo(new THREE.TorusGeometry(0.024, 0.0065, 10, 18, Math.PI));
  const mugHandle = new THREE.Mesh(mugHandleGeo, mugMat);
  mugHandle.rotation.z = Math.PI / 2;
  mugHandle.position.set(-0.048, 0.058, 0);
  mugHandle.castShadow = true;
  mugGroup.add(mugHandle);

  // Subtle floor studio power/XLR cable running cleanly around the pedestal base
  const floorCableCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.06, 0.025, -0.16),
    new THREE.Vector3(0.24, 0.006, -0.26),
    new THREE.Vector3(0.42, 0.006, -0.18),
    new THREE.Vector3(0.46, 0.006, 0.08),
  ]);
  const floorCableGeo = trackGeo(new THREE.TubeGeometry(floorCableCurve, 22, 0.007, 8, false));
  const floorCable = new THREE.Mesh(floorCableGeo, cableMat);
  floorCable.castShadow = true;
  root.add(floorCable);

  return {
    root,
    dispose: () => {
      disposableGeometries.forEach((g) => g.dispose());
      disposableMaterials.forEach((m) => m.dispose());
      disposableTextures.forEach((t) => t.dispose());
    },
  };
}
