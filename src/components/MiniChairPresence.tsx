import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { buildMiniChair, createContactShadowTexture } from '../lib/chair3d';
import { createRealMascotTexture, MASCOT_ASPECT } from '../lib/mascotTexture';

interface MiniChairPresenceProps {
  liveMode?: boolean;
  compactLive?: boolean;
  fullScreen?: boolean;
}

const COMPACT_CAMERA_POS = new THREE.Vector3(0, 0.85, 2.35);
const FULLSCREEN_CAMERA_POS = new THREE.Vector3(0, 0.92, 2.75);
const TARGET_POS = new THREE.Vector3(0, 0.45, -0.02);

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
    renderer.toneMappingExposure = 1.08;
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

    const camera = new THREE.PerspectiveCamera(fullScreen ? 30 : 32, width / height, 0.1, 20);
    camera.position.copy(fullScreen ? FULLSCREEN_CAMERA_POS : COMPACT_CAMERA_POS);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(TARGET_POS);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.08;
    controls.enableZoom = fullScreen;
    controls.minDistance = 1.4;
    controls.maxDistance = 5.0;
    controls.enablePan = false;
    controls.minPolarAngle = 0.25;
    controls.maxPolarAngle = Math.PI * 0.48;
    controls.update();

    const hemiLight = new THREE.HemisphereLight(0xf1f5f9, 0x94a3b8, 0.85);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff7ec, 1.85);
    keyLight.position.set(2.2, 4.2, 2.8);
    keyLight.castShadow = !isSoftwareGl;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 10;
    keyLight.shadow.camera.left = -1.8;
    keyLight.shadow.camera.right = 1.8;
    keyLight.shadow.camera.top = 1.8;
    keyLight.shadow.camera.bottom = -1.8;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xdbeafe, 0.78);
    rimLight.position.set(-2.5, 2.0, -2.5);
    scene.add(rimLight);

    // Transparent shadow-receiving floor plane + soft radial contact shadows
    const shadowFloorGeo = new THREE.PlaneGeometry(6, 6);
    const shadowFloorMat = new THREE.ShadowMaterial({ opacity: 0.14 });
    const shadowFloorMesh = new THREE.Mesh(shadowFloorGeo, shadowFloorMat);
    shadowFloorMesh.rotation.x = -Math.PI / 2;
    shadowFloorMesh.position.y = 0;
    shadowFloorMesh.receiveShadow = true;
    scene.add(shadowFloorMesh);

    const contactTexture = createContactShadowTexture();
    contactTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();

    const chairContactGeo = new THREE.PlaneGeometry(0.76, 0.76);
    const chairContactMat = new THREE.MeshBasicMaterial({
      map: contactTexture,
      transparent: true,
      depthWrite: false,
      opacity: 0.48,
    });
    const chairContactMesh = new THREE.Mesh(chairContactGeo, chairContactMat);
    chairContactMesh.rotation.x = -Math.PI / 2;
    chairContactMesh.position.set(0, 0.002, -0.33);
    scene.add(chairContactMesh);

    const mascotContactGeo = new THREE.PlaneGeometry(0.62, 0.62);
    const mascotContactMat = new THREE.MeshBasicMaterial({
      map: contactTexture,
      transparent: true,
      depthWrite: false,
      opacity: 0.5,
    });
    const mascotContactMesh = new THREE.Mesh(mascotContactGeo, mascotContactMat);
    mascotContactMesh.rotation.x = -Math.PI / 2;
    mascotContactMesh.position.set(0, 0.003, 0.28);
    scene.add(mascotContactMesh);

    // Smaller slate-grey mini chair behind
    const chair = buildMiniChair('grey');
    chair.root.scale.setScalar(0.52);
    chair.root.position.set(0, 0, -0.32);
    scene.add(chair.root);

    // Real Miruo mascot standing directly in front of the smaller chair
    const mascotHeight = 1.0;
    const mascotMaterial = new THREE.SpriteMaterial({
      transparent: true,
      toneMapped: false,
      depthWrite: true,
      alphaTest: 0.05,
      visible: false,
    });
    const mascotSprite = new THREE.Sprite(mascotMaterial);
    mascotSprite.center.set(0.5, 0);
    mascotSprite.scale.set(mascotHeight * MASCOT_ASPECT, mascotHeight, 1);
    mascotSprite.position.set(0, 0, 0.28);
    scene.add(mascotSprite);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    let frameId = 0;
    let isDisposed = false;
    let renderBusy = false;
    let renderDirty = false;
    let activeMascotTexture: THREE.CanvasTexture | null = null;
    let textureLoadToken = 0;

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (isDisposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync ? gl.getSyncParameter(sync, gl.SYNC_STATUS) : gl.SIGNALED;
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function requestRender() {
      if (isDisposed) return;
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame(() => {
        if (isDisposed) return;
        renderDirty = false;

        const didDamp = controls.update();
        if (didDamp && controls.enableDamping) {
          renderDirty = true;
        }

        renderer.render(scene, camera);

        const done = () => {
          renderBusy = false;
          if (renderDirty && !isDisposed) {
            requestRender();
          }
        };
        if (isSoftwareGl) {
          afterDraw(done);
        } else {
          done();
        }
      });
    }

    const loadMascotForTheme = () => {
      const token = ++textureLoadToken;
      const isDark = document.documentElement.classList.contains('dark');
      createRealMascotTexture(isDark)
        .then((texture) => {
          if (isDisposed || token !== textureLoadToken) {
            texture.dispose();
            return;
          }
          texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
          const prev = activeMascotTexture;
          activeMascotTexture = texture;
          mascotMaterial.map = texture;
          mascotMaterial.visible = true;
          mascotMaterial.needsUpdate = true;
          prev?.dispose();
          requestRender();
        })
        .catch(() => {
          // Keep scene responsive even if texture creation fails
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

    const handleControlChange = () => {
      requestRender();
    };
    controls.addEventListener('change', handleControlChange);

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || isDisposed) return;
      const nextWidth = Math.max(entry.contentRect.width, 64);
      const nextHeight = Math.max(entry.contentRect.height, 64);
      camera.aspect = nextWidth / nextHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(nextWidth, nextHeight);
      requestRender();
    });
    resizeObserver.observe(container);

    requestRender();

    return () => {
      isDisposed = true;
      cancelAnimationFrame(frameId);
      window.clearTimeout(frameId);
      themeObserver.disconnect();
      resizeObserver.disconnect();
      controls.removeEventListener('change', handleControlChange);
      controls.dispose();
      chair.dispose();
      activeMascotTexture?.dispose();
      mascotMaterial.dispose();
      shadowFloorGeo.dispose();
      shadowFloorMat.dispose();
      chairContactGeo.dispose();
      chairContactMat.dispose();
      mascotContactGeo.dispose();
      mascotContactMat.dispose();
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
        aria-label="3D mini chair with Miruo mascot"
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
      ? 'h-[clamp(4.25rem,11dvh,5.5rem)] w-[clamp(4.25rem,11dvh,5.5rem)]'
      : 'h-[clamp(5.25rem,14dvh,7rem)] w-[clamp(5.25rem,14dvh,7rem)]';

  return (
    <div
      aria-label="3D mini chair with Miruo mascot"
      className={`relative mx-auto flex shrink-0 items-center justify-center transition-[width,height] duration-300 ${sizeClass}`}
    >
      <div
        ref={canvasMountRef}
        className="h-full w-full cursor-grab active:cursor-grabbing"
      />
    </div>
  );
}
