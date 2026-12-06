import { Delaunay } from 'https://cdn.jsdelivr.net/npm/d3-delaunay@6/+esm';

const GRID_SIZE = 192;
const TOTAL_SEEDS = GRID_SIZE * GRID_SIZE; // 36,864
const ANIMATION_DURATION_MS = 4000; // Exactly 4 seconds for main animation
const FADE_DURATION_MS = 500;      // Exactly 2 seconds for second opacity animation
const REFERENCE_PATH = 'assets/reference.png';
const MAX_UPLOAD_DIMENSION = 8192;

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('file-input');
const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

// Pre-allocated typed arrays for zero-GC animation loop
const srcX = new Float64Array(TOTAL_SEEDS);
const srcY = new Float64Array(TOTAL_SEEDS);
const dstX = new Float64Array(TOTAL_SEEDS);
const dstY = new Float64Array(TOTAL_SEEDS);
const isTargetPixel = new Uint8Array(TOTAL_SEEDS); 
const currentPoints = new Float64Array(TOTAL_SEEDS * 2);
const seedColors = new Array(TOTAL_SEEDS);

let targetPixels = null;
let targetValidMask = null;
let activeRafId = null;
let isProcessing = false;

function triggerErrorFeedback() {
  dropzone.classList.remove('error-shake');
  void dropzone.offsetWidth;
  dropzone.classList.add('error-shake');
}

function resampleToGrid(sourceImage) {
  const srcW = sourceImage.naturalWidth || sourceImage.width;
  const srcH = sourceImage.naturalHeight || sourceImage.height;

  if (!srcW || !srcH || srcW > MAX_UPLOAD_DIMENSION || srcH > MAX_UPLOAD_DIMENSION) {
    throw new Error('Invalid or oversized image dimensions.');
  }

  const cropSize = Math.min(srcW, srcH);
  const offsetX = Math.floor((srcW - cropSize) / 2);
  const offsetY = Math.floor((srcH - cropSize) / 2);

  let currentCanvas = document.createElement('canvas');
  let currentCtx = currentCanvas.getContext('2d', { willReadFrequently: true });

  let stepSize = cropSize;
  if (stepSize > GRID_SIZE * 2) {
    stepSize = Math.pow(2, Math.floor(Math.log2(stepSize)));
    if (stepSize > 1024) stepSize = 1024;
  }

  currentCanvas.width = stepSize;
  currentCanvas.height = stepSize;
  currentCtx.imageSmoothingEnabled = true;
  currentCtx.imageSmoothingQuality = 'high';
  currentCtx.drawImage(sourceImage, offsetX, offsetY, cropSize, cropSize, 0, 0, stepSize, stepSize);

  while (stepSize > GRID_SIZE) {
    const nextSize = Math.max(GRID_SIZE, Math.floor(stepSize / 2));
    const nextCanvas = document.createElement('canvas');
    nextCanvas.width = nextSize;
    nextCanvas.height = nextSize;
    const nextCtx = nextCanvas.getContext('2d', { willReadFrequently: true });
    nextCtx.imageSmoothingEnabled = true;
    nextCtx.imageSmoothingQuality = 'high';
    nextCtx.drawImage(currentCanvas, 0, 0, stepSize, stepSize, 0, 0, nextSize, nextSize);

    currentCanvas = nextCanvas;
    currentCtx = nextCtx;
    stepSize = nextSize;
  }

  return currentCtx.getImageData(0, 0, GRID_SIZE, GRID_SIZE);
}

function rgbToLab(r, g, b) {
  let lr = r / 255;
  let lg = g / 255;
  let lb = b / 255;

  lr = lr > 0.04045 ? Math.pow((lr + 0.055) / 1.055, 2.4) : lr / 12.92;
  lg = lg > 0.04045 ? Math.pow((lg + 0.055) / 1.055, 2.4) : lg / 12.92;
  lb = lb > 0.04045 ? Math.pow((lb + 0.055) / 1.055, 2.4) : lb / 12.92;

  let x = (lr * 0.4124564 + lg * 0.3575761 + lb * 0.1804375) / 0.95047;
  let y = (lr * 0.2126729 + lg * 0.7151522 + lb * 0.0721750) / 1.00000;
  let z = (lr * 0.0193339 + lg * 0.1191920 + lb * 0.9503041) / 1.08883;

  const epsilon = 0.008856;
  const kappa = 903.3;

  x = x > epsilon ? Math.cbrt(x) : (kappa * x + 16) / 116;
  y = y > epsilon ? Math.cbrt(y) : (kappa * y + 16) / 116;
  z = z > epsilon ? Math.cbrt(z) : (kappa * z + 16) / 116;

  const L = 116 * y - 16;
  const a = 500 * (x - y);
  const bVal = 200 * (y - z);

  return [L, a, bVal];
}

function computeLabMortonKey(L, a, b) {
  const qL = Math.max(0, Math.min(1023, Math.round((L / 100) * 1023)));
  const qa = Math.max(0, Math.min(1023, Math.round(((a + 128) / 255) * 1023)));
  const qb = Math.max(0, Math.min(1023, Math.round(((b + 128) / 255) * 1023)));

  let code = 0;
  for (let i = 0; i < 10; i++) {
    code |= ((qL >> i) & 1) << (3 * i + 2);
    code |= ((qa >> i) & 1) << (3 * i + 1);
    code |= ((qb >> i) & 1) << (3 * i);
  }
  return code;
}

function analyzePixels(rgbaData) {
  const entries = new Array(TOTAL_SEEDS);
  for (let i = 0; i < TOTAL_SEEDS; i++) {
    const offset = i * 4;
    const r = rgbaData[offset];
    const g = rgbaData[offset + 1];
    const b = rgbaData[offset + 2];
    const [L, a, bVal] = rgbToLab(r, g, b);
    entries[i] = {
      index: i,
      L,
      a,
      b: bVal,
      key: computeLabMortonKey(L, a, bVal)
    };
  }
  entries.sort((p1, p2) => p1.key - p2.key);
  return entries;
}

function computeLockedBackgroundMapping(sourceRgba) {
  const sourceSortedEntries = analyzePixels(sourceRgba);

  const validTargetEntries = [];
  for (let i = 0; i < TOTAL_SEEDS; i++) {
    if (targetValidMask[i] === 1) {
      const offset = i * 4;
      const r = targetPixels[offset];
      const g = targetPixels[offset + 1];
      const b = targetPixels[offset + 2];
      const [L, a, bVal] = rgbToLab(r, g, b);
      validTargetEntries.push({
        index: i,
        L,
        a,
        b: bVal,
        key: computeLabMortonKey(L, a, bVal)
      });
    }
  }

  validTargetEntries.sort((p1, p2) => p1.key - p2.key);
  const numValid = validTargetEntries.length;

  for (let i = 0; i < TOTAL_SEEDS; i++) {
    const sx = (i % GRID_SIZE) + 0.5;
    const sy = Math.floor(i / GRID_SIZE) + 0.5;
    srcX[i] = sx;
    srcY[i] = sy;
    dstX[i] = sx; 
    dstY[i] = sy;
    isTargetPixel[i] = 0;

    const rgbaOffset = i * 4;
    const r = sourceRgba[rgbaOffset];
    const g = sourceRgba[rgbaOffset + 1];
    const b = sourceRgba[rgbaOffset + 2];
    seedColors[i] = `rgb(${r},${g},${b})`;
  }

  if (numValid > 0) {
    for (let rank = 0; rank < TOTAL_SEEDS; rank++) {
      const srcIdx = sourceSortedEntries[rank].index;
      const targetRank = Math.min(numValid - 1, Math.floor((rank / TOTAL_SEEDS) * numValid));
      const targetEntry = validTargetEntries[targetRank];
      const dstIdx = targetEntry.index;

      dstX[srcIdx] = (dstIdx % GRID_SIZE) + 0.5;
      dstY[srcIdx] = Math.floor(dstIdx / GRID_SIZE) + 0.5;
      isTargetPixel[srcIdx] = 1;
    }
  }

  for (let i = 0; i < TOTAL_SEEDS; i++) {
    if (isTargetPixel[i] === 0) {
      dstX[i] = srcX[i];
      dstY[i] = srcY[i];
      seedColors[i] = '#000000';
    }
  }
}

function loadReferenceImage() {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const imgData = resampleToGrid(img);
        targetPixels = imgData.data;
        targetValidMask = new Uint8Array(TOTAL_SEEDS);

        for (let i = 0; i < TOTAL_SEEDS; i++) {
          const offset = i * 4;
          const r = targetPixels[offset];
          const g = targetPixels[offset + 1];
          const b = targetPixels[offset + 2];
          const alpha = targetPixels[offset + 3];

          if (alpha > 20 && !(r < 10 && g < 10 && b < 10)) {
            targetValidMask[i] = 1;
          } else {
            targetValidMask[i] = 0;
          }
        }
        resolve();
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => {
      reject(new Error(`Failed to load ${REFERENCE_PATH}`));
    };
    img.src = REFERENCE_PATH;
  });
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function computeMidFlightPerturbation(seedIndex, progress) {
  if (isTargetPixel[seedIndex] === 0) return [0, 0];
  const envelope = Math.sin(progress * Math.PI);
  const angle = (seedIndex * 2.399963229728653) % (Math.PI * 2);
  const radius = 0.22 * envelope;
  return [Math.cos(angle) * radius, Math.sin(angle) * radius];
}

function renderVoronoiFrame(renderScale, bleedAmount, fadeProgress = 0) {
  const delaunay = new Delaunay(currentPoints);
  const voronoi = delaunay.voronoi([0, 0, GRID_SIZE, GRID_SIZE]);

  ctx.save();
  ctx.scale(renderScale, renderScale);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, GRID_SIZE, GRID_SIZE);

  for (let i = 0; i < TOTAL_SEEDS; i++) {
    const poly = voronoi.cellPolygon(i);
    if (!poly || poly.length < 3) continue;

    // Calculate approximate polygon bounding box size / area width-height span
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let v = 0; v < poly.length; v++) {
      const px = poly[v][0];
      const py = poly[v][1];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const span = Math.max(maxX - minX, maxY - minY);

    // Default opacity is fully opaque (1.0)
    let alpha = 1.0;

    // If polygon takes up more space than 1px (span > 1.2), apply the second fade animation down to 0.2
    if (span > 1.2 && fadeProgress > 0) {
      alpha = 1.0 - (0.7 * fadeProgress); // Drops smoothly from 1.0 to 0.2
    }

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = seedColors[i];
    ctx.beginPath();

    if (bleedAmount > 0 && isTargetPixel[i] === 1) {
      const cx = currentPoints[i * 2];
      const cy = currentPoints[i * 2 + 1];

      for (let v = 0; v < poly.length - 1; v++) {
        const vx = poly[v][0];
        const vy = poly[v][1];
        const dx = vx - cx;
        const dy = vy - cy;
        const dist = Math.hypot(dx, dy) || 1;
        const ex = vx + (dx / dist) * bleedAmount;
        const ey = vy + (dy / dist) * bleedAmount;

        if (v === 0) {
          ctx.moveTo(ex, ey);
        } else {
          ctx.lineTo(ex, ey);
        }
      }
    } else {
      ctx.moveTo(poly[0][0], poly[0][1]);
      for (let v = 1; v < poly.length - 1; v++) {
        ctx.lineTo(poly[v][0], poly[v][1]);
      }
    }

    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  ctx.restore();
}

function startVoronoiAnimation(sourceImageData) {
  if (activeRafId !== null) {
    cancelAnimationFrame(activeRafId);
    activeRafId = null;
  }

  const rect = dropzone.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pixelDim = Math.max(256, Math.round(rect.width * dpr));
  canvas.width = pixelDim;
  canvas.height = pixelDim;
  const renderScale = pixelDim / GRID_SIZE;

  const srcOffscreen = document.createElement('canvas');
  srcOffscreen.width = GRID_SIZE;
  srcOffscreen.height = GRID_SIZE;
  srcOffscreen.getContext('2d').putImageData(sourceImageData, 0, 0);

  dropzone.classList.add('has-image');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(srcOffscreen, 0, 0, canvas.width, canvas.height);

  computeLockedBackgroundMapping(sourceImageData.data);

  const startTime = performance.now();

  function tick(now) {
    const elapsed = now - startTime;
    
    if (elapsed < ANIMATION_DURATION_MS) {
      // Phase 1: Main 4-second rearrangement animation
      const rawProgress = elapsed / ANIMATION_DURATION_MS;
      const eased = easeInOutCubic(rawProgress);
      const bleed = Math.sin(rawProgress * Math.PI) * 0.045;

      for (let i = 0; i < TOTAL_SEEDS; i++) {
        const [jx, jy] = computeMidFlightPerturbation(i, rawProgress);
        const x = srcX[i] + (dstX[i] - srcX[i]) * eased + jx;
        const y = srcY[i] + (dstY[i] - srcY[i]) * eased + jy;

        currentPoints[i * 2] = Math.max(0.001, Math.min(GRID_SIZE - 0.001, x));
        currentPoints[i * 2 + 1] = Math.max(0.001, Math.min(GRID_SIZE - 0.001, y));
      }

      renderVoronoiFrame(renderScale, bleed, 0);
      activeRafId = requestAnimationFrame(tick);
    } else {
      // Phase 2: Secondary 2-second animation fading large polygons down to 0.2 opacity
      const fadeElapsed = elapsed - ANIMATION_DURATION_MS;
      const fadeProgress = Math.min(1, fadeElapsed / FADE_DURATION_MS);

      // Lock seeds at their final destination points
      for (let i = 0; i < TOTAL_SEEDS; i++) {
        currentPoints[i * 2] = dstX[i];
        currentPoints[i * 2 + 1] = dstY[i];
      }

      renderVoronoiFrame(renderScale, 0, fadeProgress);

      if (fadeProgress >= 1) {
        activeRafId = null;
        return;
      }

      activeRafId = requestAnimationFrame(tick);
    }
  }

  activeRafId = requestAnimationFrame(tick);
}

async function handleUserFile(file) {
  if (!file || isProcessing) return;

  if (!file.type || !file.type.startsWith('image/')) {
    triggerErrorFeedback();
    return;
  }

  isProcessing = true;

  try {
    if (!targetValidMask) {
      await loadReferenceImage();
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    await new Promise((resolve, reject) => {
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve();
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Corrupted or unsupported image file.'));
      };
      img.src = objectUrl;
    });

    const sourceImageData = resampleToGrid(img);
    startVoronoiAnimation(sourceImageData);
  } catch (err) {
    console.error(err);
    triggerErrorFeedback();
  } finally {
    isProcessing = false;
    fileInput.value = '';
  }
}

loadReferenceImage().catch((err) => {
  console.error('Reference image error:', err);
});

dropzone.addEventListener('click', () => {
  fileInput.click();
});

dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleUserFile(file);
});

['dragenter', 'dragover'].forEach((eventName) => {
  dropzone.addEventListener(eventName, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.add('drag-over');
  });
});

['dragleave', 'drop'].forEach((eventName) => {
  dropzone.addEventListener(eventName, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.remove('drag-over');
  });
});

dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) handleUserFile(file);
});

window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());
