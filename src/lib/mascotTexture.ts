import * as THREE from 'three';
import miruoDarkImg from '../assets/images/miruo_hybrid_dark_1795454523737.jpg';
import miruoLightImg from '../assets/images/miruo_hybrid_light_1795454523757.jpg';

const CROP_X = 215;
const CROP_Y = 112;
const CROP_W = 466; // 215..680
const CROP_H = 990; // 112..1101 (ends flush at shoe bottoms)

export const MASCOT_ASPECT = CROP_W / CROP_H;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

/**
 * Extracts a clean transparent RGBA texture of the real Miruo mascot artwork
 * using the dark studio image for exact outer silhouette segmentation and
 * applying the theme-appropriate artwork (light or dark) with feathered edges.
 */
export async function createRealMascotTexture(isDark: boolean): Promise<THREE.CanvasTexture> {
  const [darkImg, lightImg] = await Promise.all([
    loadImage(miruoDarkImg),
    isDark ? Promise.resolve(null) : loadImage(miruoLightImg),
  ]);

  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = CROP_W;
  maskCanvas.height = CROP_H;
  const maskCtx = maskCanvas.getContext('2d');
  if (!maskCtx) {
    throw new Error('2D canvas context unavailable');
  }
  maskCtx.drawImage(darkImg, CROP_X, CROP_Y, CROP_W, CROP_H, 0, 0, CROP_W, CROP_H);
  const darkData = maskCtx.getImageData(0, 0, CROP_W, CROP_H).data;

  // Flood-fill outer black background down to y = 1094 - CROP_Y (= 982)
  // so rounded shoe-sole shadows are never eroded.
  const total = CROP_W * CROP_H;
  const isBg = new Uint8Array(total);
  const floodMaxY = Math.min(CROP_H - 8, 982);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const isDarkBgPixel = (idx: number) => {
    const p = idx * 4;
    return Math.max(darkData[p], darkData[p + 1], darkData[p + 2]) < 21;
  };

  const enqueue = (idx: number) => {
    if (!isBg[idx] && isDarkBgPixel(idx)) {
      isBg[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < CROP_W; x += 1) {
    enqueue(x);
  }
  for (let y = 0; y <= floodMaxY; y += 1) {
    enqueue(y * CROP_W);
    enqueue(y * CROP_W + (CROP_W - 1));
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % CROP_W;
    const y = (idx - x) / CROP_W;

    if (x > 0) enqueue(idx - 1);
    if (x + 1 < CROP_W) enqueue(idx + 1);
    if (y > 0) enqueue(idx - CROP_W);
    if (y < floodMaxY) enqueue(idx + CROP_W);
  }

  // Carry outer background mask cleanly down past the bottom shoe rows
  for (let y = floodMaxY + 1; y < CROP_H; y += 1) {
    for (let x = 0; x < CROP_W; x += 1) {
      const idx = y * CROP_W + x;
      const aboveIdx = (y - 1) * CROP_W + x;
      if (isBg[aboveIdx] || x < 98 || x > CROP_W - 99) {
        if (isDarkBgPixel(idx) || isBg[aboveIdx]) {
          isBg[idx] = 1;
        }
      }
    }
  }

  // Draw the target theme image into output canvas and apply smooth alpha edge
  const outCanvas = document.createElement('canvas');
  outCanvas.width = CROP_W;
  outCanvas.height = CROP_H;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    throw new Error('2D output canvas context unavailable');
  }

  const srcImg = isDark || !lightImg ? darkImg : lightImg;
  outCtx.drawImage(srcImg, CROP_X, CROP_Y, CROP_W, CROP_H, 0, 0, CROP_W, CROP_H);
  const outImageData = outCtx.getImageData(0, 0, CROP_W, CROP_H);
  const outData = outImageData.data;

  for (let y = 0; y < CROP_H; y += 1) {
    for (let x = 0; x < CROP_W; x += 1) {
      const idx = y * CROP_W + x;
      const p = idx * 4;
      if (isBg[idx]) {
        outData[p + 3] = 0;
        continue;
      }

      // Soft anti-aliased feather on 1px boundary touching background
      const touchesBg =
        (x > 0 && isBg[idx - 1]) ||
        (x + 1 < CROP_W && isBg[idx + 1]) ||
        (y > 0 && isBg[idx - CROP_W]) ||
        (y + 1 < CROP_H && isBg[idx + CROP_W]);

      if (touchesBg) {
        const peak = Math.max(darkData[p], darkData[p + 1], darkData[p + 2]);
        const alpha = Math.max(0, Math.min(255, Math.round(((peak - 14) / 56) * 255)));
        outData[p + 3] = alpha;
      } else {
        outData[p + 3] = 255;
      }
    }
  }

  outCtx.putImageData(outImageData, 0, 0);

  const texture = new THREE.CanvasTexture(outCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
