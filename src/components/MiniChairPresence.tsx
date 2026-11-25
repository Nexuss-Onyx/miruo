import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { buildMiniChair, buildMiniTable, createContactShadowTexture } from '../lib/chair3d';
import { createMiruoSurfaceTexture } from '../lib/mascotTexture';
import { buildPodcastTableGear } from '../lib/podcastGear3d';
import { buildSeatedMiruoMascot } from '../lib/seatedMascot3d';

interface MiniChairPresenceProps {
  liveMode?: boolean;
  compactLive?: boolean;
  fullScreen?: boolean;
}

const COMPACT_CAMERA_POS = new THREE.Vector3(0.15, 0.72, 2.02);
const FULLSCREEN_CAMERA_POS = new THREE.Vector3(0.30, 1.42, 6.10);
const TARGET_POS = new THREE.Vector3(0, 0.42, 0.24);
const FULLSCREEN_VIEW_OFFSET_Y = 0.17;

function detectSoftwareWebGl(): boolean {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2');
  if (!gl) return true;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
  const gpu = String(gl.getParameter(param));
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
}

export function MiniChairPresence({
  liveMode = false,
  compactLive = false,
  fullScreen = false,
}: MiniChairPresenceProps) {
  const canvasMountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = canvasMountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareWebGl();
    const width = Math.max(container.clientWidth, 88);
    const height = Math.max(container.clientHeight, 88);

    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.94;
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envTarget = pmremGenerator.fromScene(roomEnv, 0.04);
    scene.environment = envTarget.texture;
    roomEnv.dispose();
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(fullScreen ? 36 : 32, width / height, 0.1, 20);
    camera.position.copy(fullScreen ? FULLSCREEN_CAMERA_POS : COMPACT_CAMERA_POS);
    if (fullScreen) {
      camera.setViewOffset(width, height, 0, Math.round(height * FULLSCREEN_VIEW_OFFSET_Y), width, height);
    }

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(TARGET_POS);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.enableZoom = fullScreen;
    controls.minDistance = 1.2;
    controls.maxDistance = 10.0;
    controls.enablePan = false;
    controls.minPolarAngle = 0.25;
    controls.maxPolarAngle = Math.PI * 0.48;
    controls.update();

    // Warm-tinted hemisphere for natural ceramic shading (not cool blue-white)
    const hemiLight = new THREE.HemisphereLight(0xf5efe4, 0x7c8694, 0.58);
    scene.add(hemiLight);

    // Top-left-front key light — warm tinted, moderate intensity to preserve ceramic gradients
    const keyLight = new THREE.DirectionalLight(0xfff2dc, 1.08);
    keyLight.position.set(-2.1, 3.8, 2.6);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 10;
    keyLight.shadow.camera.left = -1.5;
    keyLight.shadow.camera.right = 1.5;
    keyLight.shadow.camera.top = 1.5;
    keyLight.shadow.camera.bottom = -1.4;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.018;
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xf1f5f9, 0.22);
    fillLight.position.set(1.8, 1.4, 2.2);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xdbeafe, 0.38);
    rimLight.position.set(2.2, 2.2, -2.5);
    scene.add(rimLight);

    // Transparent shadow-receiving floor plane + soft radial contact shadows
    const shadowFloorGeo = new THREE.PlaneGeometry(6, 6);
    const shadowFloorMat = new THREE.ShadowMaterial({ opacity: 0.15 });
    const shadowFloorMesh = new THREE.Mesh(shadowFloorGeo, shadowFloorMat);
    shadowFloorMesh.rotation.x = -Math.PI / 2;
    shadowFloorMesh.position.y = 0;
    shadowFloorMesh.receiveShadow = true;
    scene.add(shadowFloorMesh);

    const contactTexture = createContactShadowTexture();
    contactTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();

    const chairContactGeo = new THREE.PlaneGeometry(0.56, 0.56);
    const chairContactMat = new THREE.MeshBasicMaterial({
      map: contactTexture,
      transparent: true,
      depthWrite: false,
      opacity: 0.36,
    });
    const chairContactMesh = new THREE.Mesh(chairContactGeo, chairContactMat);
    chairContactMesh.rotation.x = -Math.PI / 2;
    chairContactMesh.position.set(0, 0.002, 0);
    scene.add(chairContactMesh);

    // Tailored mini slate-grey chair fitted beneath the larger prominent mascot
    const chair = buildMiniChair('grey');
    chair.root.scale.setScalar(0.42);
    chair.root.position.set(0, 0, 0);
    scene.add(chair.root);

    // Soft seat-cushion contact shadow beneath seated Miruo
    const seatContactGeo = new THREE.PlaneGeometry(0.66, 0.66);
    const seatContactMat = new THREE.MeshBasicMaterial({
      map: contactTexture,
      transparent: true,
      depthWrite: false,
      opacity: 0.48,
    });
    const seatContactMesh = new THREE.Mesh(seatContactGeo, seatContactMat);
    seatContactMesh.rotation.x = -Math.PI / 2;
    seatContactMesh.position.set(0, 0.222, -0.02);
    chair.upperGroup.add(seatContactMesh);

    // Larger seated Miruo sitting on the chair with folded dangling legs above the floor
    const mascot = buildSeatedMiruoMascot(0.22);
    chair.upperGroup.add(mascot.root);

    // Discussion add-ons: rounded-square pedestal table in front of Miruo
    // flanked by two exact duplicates of the current mini chair
    const tablePosZ = 0.57;
    const table = buildMiniTable();
    table.root.scale.setScalar(0.42);
    table.root.position.set(0, 0, tablePosZ);
    scene.add(table.root);

    // Podcast environment props on and around the table (desktop mic, dual boom mics, mixer, headphones, mug)
    const podcastGear = buildPodcastTableGear(0.92);
    table.root.add(podcastGear.root);

    const tableContactGeo = new THREE.PlaneGeometry(0.54, 0.54);
    const tableContactMat = new THREE.MeshBasicMaterial({
      map: contactTexture,
      transparent: true,
      depthWrite: false,
      opacity: 0.36,
    });
    const tableContactMesh = new THREE.Mesh(tableContactGeo, tableContactMat);
    tableContactMesh.rotation.x = -Math.PI / 2;
    tableContactMesh.position.set(0, 0.002, tablePosZ);
    scene.add(tableContactMesh);

    const duplicatedChairs = [-1, 1].map((side) => {
      const guestChair = buildMiniChair('grey');
      guestChair.root.scale.setScalar(0.42);
      guestChair.root.position.set(side * 0.475, 0, tablePosZ);
      guestChair.root.rotation.y = -side * Math.PI * 0.47;
      scene.add(guestChair.root);

      const guestContactMesh = new THREE.Mesh(chairContactGeo, chairContactMat);
      guestContactMesh.rotation.x = -Math.PI / 2;
      guestContactMesh.position.set(side * 0.475, 0.002, tablePosZ);
      scene.add(guestContactMesh);

      return guestChair;
    });

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    // Coupled spring-damper + pendulum physics state
    // Note: in Three.js, negative knee rotation.x swings hanging legs forward (+Z)
    // away from the chair base, while positive rotation.x hits the chair base.
    const baseUpperY = chair.upperGroup.position.y;
    const physics = {
      bounceY: 0.045,
      bounceVel: -0.18,
      pitchX: -0.04,
      pitchVelX: 0.1,
      swivelY: 0.0,
      swivelVelY: 0.2,
      leftLegAngle: -0.24,
      leftLegVel: 0.55,
      rightLegAngle: -0.14,
      rightLegVel: 0.35,
    };

    let frameId = 0;
    let isDisposed = false;
    let activeMascotTexture: THREE.CanvasTexture | null = null;
    let textureLoadToken = 0;
    let lastTimeMs = performance.now();
    let elapsedTime = 0;
    let pointerDownPos: { x: number; y: number } | null = null;
    let lastAzimuth = controls.getAzimuthalAngle();

    const stepPhysics = (dt: number) => {
      elapsedTime += dt;

      // Pneumatic chair spring-damper suspension
      const bounceK = 155;
      const bounceD = 12.5;
      const breathY = Math.sin(elapsedTime * 1.45) * 0.0022;
      const bounceAcc = -bounceK * (physics.bounceY - breathY) - bounceD * physics.bounceVel;
      physics.bounceVel += bounceAcc * dt;
      physics.bounceY += physics.bounceVel * dt;

      // Subtle backrest/seat tilt spring
      const pitchK = 110;
      const pitchD = 10.5;
      const restPitch = Math.sin(elapsedTime * 0.95) * 0.008;
      const pitchAcc = -pitchK * (physics.pitchX - restPitch) - pitchD * physics.pitchVelX;
      physics.pitchVelX += pitchAcc * dt;
      physics.pitchX += physics.pitchVelX * dt;

      // Subtle chair swivel return spring
      const swivelK = 52;
      const swivelD = 8.0;
      const swivelAcc = -swivelK * physics.swivelY - swivelD * physics.swivelVelY;
      physics.swivelVelY += swivelAcc * dt;
      physics.swivelY += physics.swivelVelY * dt;

      chair.upperGroup.position.y = baseUpperY + physics.bounceY;
      chair.upperGroup.rotation.x = physics.pitchX;
      chair.upperGroup.rotation.y = physics.swivelY;

      // Seated torso subtle follow-through
      mascot.torsoGroup.rotation.x = physics.pitchX * 0.45 + Math.sin(elapsedTime * 1.45 - 0.3) * 0.012;

      // Subtle arm/hand inertia follow-through keeping hands resting gently on lap
      const armBreath = Math.sin(elapsedTime * 1.45 - 0.5) * 0.018;
      const armBounce = Math.max(-0.14, Math.min(0.14, physics.bounceVel * 0.16));
      mascot.leftArmPivot.rotation.x = armBreath - armBounce;
      mascot.rightArmPivot.rotation.x = armBreath - armBounce;
      mascot.leftArmPivot.rotation.z = physics.swivelVelY * 0.035;
      mascot.rightArmPivot.rotation.z = physics.swivelVelY * 0.035;

      // Coupled knee pendulum physics for folded legs dangling slightly above floor
      const legK = 34;
      const legD = 4.4;
      const restLegAngle = -0.08; // relaxed slightly forward (+Z) clear of chair base
      const swayForceL = Math.sin(elapsedTime * 1.9) * 0.035;
      const swayForceR = Math.sin(elapsedTime * 1.9 + 1.1) * 0.035;

      const leftAcc =
        -legK * (physics.leftLegAngle - (restLegAngle + swayForceL)) -
        legD * physics.leftLegVel +
        pitchAcc * 0.36 +
        bounceAcc * 0.18;
      physics.leftLegVel += leftAcc * dt;
      physics.leftLegAngle += physics.leftLegVel * dt;

      const rightAcc =
        -legK * (physics.rightLegAngle - (restLegAngle + swayForceR)) -
        legD * physics.rightLegVel +
        pitchAcc * 0.36 +
        bounceAcc * 0.14;
      physics.rightLegVel += rightAcc * dt;
      physics.rightLegAngle += physics.rightLegVel * dt;

      // Physical cushion-front collision stop so calves never clip backward into chair base
      const maxBackAngle = 0.04;
      const maxFwdAngle = -0.62;
      if (physics.leftLegAngle > maxBackAngle) {
        physics.leftLegAngle = maxBackAngle;
        if (physics.leftLegVel > 0) physics.leftLegVel *= -0.35;
      } else if (physics.leftLegAngle < maxFwdAngle) {
        physics.leftLegAngle = maxFwdAngle;
        if (physics.leftLegVel < 0) physics.leftLegVel *= -0.35;
      }
      if (physics.rightLegAngle > maxBackAngle) {
        physics.rightLegAngle = maxBackAngle;
        if (physics.rightLegVel > 0) physics.rightLegVel *= -0.35;
      } else if (physics.rightLegAngle < maxFwdAngle) {
        physics.rightLegAngle = maxFwdAngle;
        if (physics.rightLegVel < 0) physics.rightLegVel *= -0.35;
      }

      mascot.leftKneePivot.rotation.x = physics.leftLegAngle;
      mascot.rightKneePivot.rotation.x = physics.rightLegAngle;
      mascot.leftKneePivot.rotation.z = physics.swivelVelY * 0.045;
      mascot.rightKneePivot.rotation.z = physics.swivelVelY * 0.045;
    };

    const applyBounceImpulse = (strength = 1) => {
      physics.bounceVel -= 0.24 * strength;
      physics.pitchVelX += 0.34 * strength;
      physics.swivelVelY += (Math.random() > 0.5 ? 1 : -1) * 0.42 * strength;
      physics.leftLegVel -= 1.4 * strength;
      physics.rightLegVel -= 1.1 * strength;
    };

    const loadMascotForTheme = () => {
      const token = ++textureLoadToken;
      const isDark = document.documentElement.classList.contains('dark');
      renderer.toneMappingExposure = isDark ? 0.86 : 0.94;
      keyLight.intensity = isDark ? 0.96 : 1.12;
      fillLight.intensity = isDark ? 0.16 : 0.24;
      hemiLight.intensity = isDark ? 0.48 : 0.62;
      createMiruoSurfaceTexture(isDark)
        .then((texture) => {
          if (isDisposed || token !== textureLoadToken) {
            texture.dispose();
            return;
          }
          texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
          const prev = activeMascotTexture;
          activeMascotTexture = texture;
          mascot.setSurfaceTexture(texture, isDark);
          prev?.dispose();
          if (isSoftwareGl) {
            renderer.render(scene, camera);
          }
        })
        .catch(() => {
          // Keep chair scene responsive if texture load fails
        });
    };

    loadMascotForTheme();

    const themeObserver = new MutationObserver(() => {
      loadMascotForTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    const handlePointerDown = (e: PointerEvent) => {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };
    const handlePointerUp = (e: PointerEvent) => {
      if (!pointerDownPos) return;
      const dx = e.clientX - pointerDownPos.x;
      const dy = e.clientY - pointerDownPos.y;
      pointerDownPos = null;
      if (dx * dx + dy * dy < 36) {
        applyBounceImpulse(1.0);
      }
    };

    renderer.domElement.addEventListener('pointerdown', handlePointerDown);
    renderer.domElement.addEventListener('pointerup', handlePointerUp);

    const handleControlChange = () => {
      const nextAzimuth = controls.getAzimuthalAngle();
      const deltaAz = nextAzimuth - lastAzimuth;
      lastAzimuth = nextAzimuth;
      if (Math.abs(deltaAz) > 0.001 && Math.abs(deltaAz) < 0.5) {
        physics.swivelVelY -= deltaAz * 3.5;
        physics.leftLegVel += deltaAz * 4.0;
        physics.rightLegVel += deltaAz * 3.2;
      }
    };
    controls.addEventListener('change', handleControlChange);

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || isDisposed) return;
      const nextWidth = Math.max(entry.contentRect.width, 64);
      const nextHeight = Math.max(entry.contentRect.height, 64);
      camera.aspect = nextWidth / nextHeight;
      if (fullScreen) {
        camera.setViewOffset(
          nextWidth,
          nextHeight,
          0,
          Math.round(nextHeight * FULLSCREEN_VIEW_OFFSET_Y),
          nextWidth,
          nextHeight,
        );
      } else {
        camera.updateProjectionMatrix();
      }
      renderer.setSize(nextWidth, nextHeight);
      if (isSoftwareGl) {
        renderer.render(scene, camera);
      }
    });
    resizeObserver.observe(container);

    const tick = (nowMs: number) => {
      if (isDisposed) return;
      const dt = Math.min(0.04, Math.max(0.001, (nowMs - lastTimeMs) / 1000));
      lastTimeMs = nowMs;

      controls.update();
      stepPhysics(dt);
      renderer.render(scene, camera);

      if (isSoftwareGl) {
        frameId = window.setTimeout(() => {
          if (!isDisposed) {
            frameId = requestAnimationFrame(tick);
          }
        }, 60);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    };

    frameId = requestAnimationFrame(tick);

    return () => {
      isDisposed = true;
      cancelAnimationFrame(frameId);
      window.clearTimeout(frameId);
      themeObserver.disconnect();
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointerdown', handlePointerDown);
      renderer.domElement.removeEventListener('pointerup', handlePointerUp);
      controls.removeEventListener('change', handleControlChange);
      controls.dispose();
      chair.dispose();
      podcastGear.dispose();
      table.dispose();
      duplicatedChairs.forEach((guestChair) => guestChair.dispose());
      mascot.dispose();
      activeMascotTexture?.dispose();
      shadowFloorGeo.dispose();
      shadowFloorMat.dispose();
      chairContactGeo.dispose();
      chairContactMat.dispose();
      tableContactGeo.dispose();
      tableContactMat.dispose();
      seatContactGeo.dispose();
      seatContactMat.dispose();
      contactTexture.dispose();
      envTarget.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, [fullScreen]);

  if (fullScreen) {
    return (
      <div
        aria-label="3D mini chair with seated Miruo mascot"
        className="relative h-full w-full flex-1"
      >
        <div
          ref={canvasMountRef}
          className="h-full w-full cursor-grab active:cursor-grabbing"
        />
      </div>
    );
  }

  const sizeClass =
    liveMode && compactLive
      ? 'h-[clamp(6.5rem,17dvh,9rem)] w-[clamp(6.5rem,17dvh,9rem)]'
      : 'h-[min(52vw,clamp(9.25rem,27dvh,13.5rem))] w-[min(52vw,clamp(9.25rem,27dvh,13.5rem))]';

  return (
    <div
      aria-label="3D mini chair with seated Miruo mascot"
      className={`relative mx-auto flex shrink-0 items-center justify-center transition-[width,height] duration-300 ${sizeClass}`}
    >
      <div
        ref={canvasMountRef}
        className="h-full w-full cursor-grab active:cursor-grabbing"
      />
    </div>
  );
}
