// bubbleDetector.js — Fase 1: detecção heurística de balões de fala em Canvas.
// Estratégia: converte a página para escala de cinza, limiariza regiões claras
// de alto contraste (fundo branco típico de balão), agrupa pixels conectados
// (flood fill simplificado por blocos) e filtra por proporção/tamanho
// condizente com um balão de fala. É "progressive enhancement": barato,
// roda 100% no cliente, sem IA. Isolado para permitir trocar por um modelo de
// visão computacional (YOLO/ONNX, Gemini Vision) no futuro sem tocar no
// restante do leitor — ver `detectRegions` como único ponto de integração.

const BLOCK_SIZE = 16; // downsample em blocos para performance

/**
 * Detecta regiões candidatas a balões/painéis numa imagem (canvas ou
 * HTMLImageElement). Retorna lista ordenada de leitura (topo->baixo,
 * esquerda->direita) de { x, y, w, h } em coordenadas normalizadas (0..1).
 */
export async function detectRegions(sourceEl) {
  const { width, height } = getNaturalSize(sourceEl);
  if (!width || !height) return [];

  const sampleCanvas = document.createElement('canvas');
  const cols = Math.max(1, Math.floor(width / BLOCK_SIZE));
  const rows = Math.max(1, Math.floor(height / BLOCK_SIZE));
  sampleCanvas.width = cols;
  sampleCanvas.height = rows;
  const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(sourceEl, 0, 0, cols, rows);

  const { data } = ctx.getImageData(0, 0, cols, rows);
  const brightMask = new Uint8Array(cols * rows);

  for (let i = 0; i < cols * rows; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
    // Regiões muito claras (típicas de fundo de balão) e de baixa saturação.
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const saturation = maxC === 0 ? 0 : (maxC - minC) / maxC;
    brightMask[i] = luminance > 215 && saturation < 0.15 ? 1 : 0;
  }

  const visited = new Uint8Array(cols * rows);
  const blobs = [];

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      if (!brightMask[idx] || visited[idx]) continue;
      const blob = floodFill(brightMask, visited, cols, rows, x, y);
      if (blob) blobs.push(blob);
    }
  }

  const regions = blobs
    .map((b) => normalizeBlob(b, cols, rows))
    .filter((r) => isPlausibleBubble(r));

  regions.sort((a, b) => {
    const rowA = Math.round(a.y * 10);
    const rowB = Math.round(b.y * 10);
    if (rowA !== rowB) return rowA - rowB;
    return a.x - b.x;
  });

  return mergeOverlapping(regions);
}

function getNaturalSize(el) {
  if (el.tagName === 'CANVAS') return { width: el.width, height: el.height };
  return { width: el.naturalWidth, height: el.naturalHeight };
}

function floodFill(mask, visited, cols, rows, startX, startY) {
  const stack = [[startX, startY]];
  let minX = startX, maxX = startX, minY = startY, maxY = startY;
  let count = 0;

  while (stack.length) {
    const [x, y] = stack.pop();
    if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
    const idx = y * cols + x;
    if (visited[idx] || !mask[idx]) continue;
    visited[idx] = 1;
    count++;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
  }

  if (count < 4) return null;
  return { minX, maxX, minY, maxY, count };
}

function normalizeBlob(blob, cols, rows) {
  const w = (blob.maxX - blob.minX + 1) / cols;
  const h = (blob.maxY - blob.minY + 1) / rows;
  return {
    x: blob.minX / cols,
    y: blob.minY / rows,
    w,
    h,
    area: w * h,
    density: blob.count / (((blob.maxX - blob.minX + 1) * (blob.maxY - blob.minY + 1)) || 1)
  };
}

function isPlausibleBubble(r) {
  // Filtra regiões absurdamente pequenas (ruído) ou a página inteira
  // (fundo branco geral, não um balão específico).
  if (r.area < 0.003 || r.area > 0.35) return false;
  const aspect = r.w / r.h;
  if (aspect < 0.3 || aspect > 4) return false;
  if (r.density < 0.4) return false;
  return true;
}

function mergeOverlapping(regions) {
  const merged = [];
  for (const r of regions) {
    const overlap = merged.find((m) => rectsOverlap(m, r));
    if (overlap) {
      overlap.x = Math.min(overlap.x, r.x);
      overlap.y = Math.min(overlap.y, r.y);
      const right = Math.max(overlap.x + overlap.w, r.x + r.w);
      const bottom = Math.max(overlap.y + overlap.h, r.y + r.h);
      overlap.w = right - overlap.x;
      overlap.h = bottom - overlap.y;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

function rectsOverlap(a, b) {
  return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
}

/**
 * Aplica o efeito "spotlight": escurece tudo exceto a região informada
 * (coordenadas normalizadas 0..1) dentro do elemento overlay.
 */
export function applySpotlight(overlayEl, stageRect, region) {
  if (!region) {
    overlayEl.style.clipPath = '';
    overlayEl.hidden = true;
    return;
  }
  overlayEl.hidden = false;
  const pad = 0.02;
  const x = Math.max(0, (region.x - pad) * 100);
  const y = Math.max(0, (region.y - pad) * 100);
  const w = Math.min(100, (region.w + pad * 2) * 100);
  const h = Math.min(100, (region.h + pad * 2) * 100);
  overlayEl.style.clipPath = `polygon(
    0% 0%, 0% 100%, ${x}% 100%, ${x}% ${y}%, ${x + w}% ${y}%, ${x + w}% ${y + h}%,
    ${x}% ${y + h}%, ${x}% 100%, 100% 100%, 100% 0%
  )`;
}

/**
 * Lupa manual: desenha um recorte ampliado de `sourceEl` centrado em
 * (clientX, clientY) relativo a `targetRect`, dentro do elemento `lensEl`.
 */
export function updateMagnifier(lensEl, sourceEl, targetRect, clientX, clientY, zoom = 2.5) {
  const relX = (clientX - targetRect.left) / targetRect.width;
  const relY = (clientY - targetRect.top) / targetRect.height;
  const { width, height } = getNaturalSize(sourceEl);
  if (!width || !height) return;

  const lensSize = lensEl.offsetWidth || 220;
  const bgWidth = width * zoom;
  const bgHeight = height * zoom;
  const bgX = -(relX * bgWidth - lensSize / 2);
  const bgY = -(relY * bgHeight - lensSize / 2);

  if (!lensEl._cachedSrc || lensEl._cachedSrc !== sourceEl) {
    const dataUrl = sourceEl.tagName === 'CANVAS' ? sourceEl.toDataURL() : sourceEl.src;
    lensEl.style.backgroundImage = `url(${dataUrl})`;
    lensEl._cachedSrc = sourceEl;
  }
  lensEl.style.backgroundSize = `${bgWidth}px ${bgHeight}px`;
  lensEl.style.backgroundPosition = `${bgX}px ${bgY}px`;
  lensEl.style.left = `${clientX - lensSize / 2}px`;
  lensEl.style.top = `${clientY - lensSize / 2}px`;
}
