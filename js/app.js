// app.js — Orquestrador: estado da aplicação, navegação entre estante/leitor,
// atalhos de teclado, registro do Service Worker e ligação dos módulos.

import { Storage, getStorageEstimate } from './storage.js?v=7';
import { createParser } from './fileParser.js?v=7';
import { PageFlip } from './pageFlip.js?v=7';
import { detectRegions, applySpotlight } from './bubbleDetector.js?v=7';

// ---------- Registro do Service Worker ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
      reg.update().catch(() => {});
    }).catch((err) => {
      console.warn('Falha ao registrar Service Worker:', err);
    });
  });
}

// ---------- Captura global de erros não tratados ----------
// Sem isso, uma exceção dentro de uma Promise (ex.: falha ao carregar uma lib
// de CDN) pode deixar a UI presa no spinner de loading sem nenhuma pista
// visível para quem está usando o app (sobretudo em mobile, sem DevTools).
window.addEventListener('unhandledrejection', (event) => {
  console.error('Erro não tratado:', event.reason);
  const loadingVisible = !document.getElementById('loading-indicator')?.hidden;
  if (loadingVisible) {
    document.getElementById('loading-indicator').hidden = true;
  }
  showToast(`Erro inesperado: ${event.reason?.message || event.reason}`, 6000);
});
window.addEventListener('error', (event) => {
  console.error('Erro global:', event.error || event.message);
});

// ---------- Elementos ----------
const el = {
  shelfView: document.getElementById('shelf-view'),
  readerView: document.getElementById('reader-view'),
  shelfGrid: document.getElementById('shelf-grid'),
  dropZone: document.getElementById('drop-zone'),
  fileInput: document.getElementById('file-input'),
  loadingIndicator: document.getElementById('loading-indicator'),
  progressText: document.getElementById('progress-text'),
  flipContainer: document.getElementById('flip-container'),
  readerTitle: document.getElementById('reader-title'),
  readerPageIndicator: document.getElementById('reader-page-indicator'),
  readerStage: document.getElementById('reader-stage'),
  btnBack: document.getElementById('btn-back'),
  btnSingle: document.getElementById('btn-single'),
  btnDouble: document.getElementById('btn-double'),
  btnFocus: document.getElementById('btn-focus'),
  btnFullscreen: document.getElementById('btn-fullscreen'),
  btnSettings: document.getElementById('btn-settings'),
  settingsPanel: document.getElementById('reader-settings-panel'),
  btnDirLtr: document.getElementById('btn-dir-ltr'),
  btnDirRtl: document.getElementById('btn-dir-rtl'),
  toggleFlip3D: document.getElementById('toggle-flip3d'),
  pageSlider: document.getElementById('page-slider'),
  navPrev: document.getElementById('nav-prev'),
  navNext: document.getElementById('nav-next'),
  spotlightOverlay: document.getElementById('spotlight-overlay'),
  magnifier: document.getElementById('magnifier'),
  zoomBadge: document.getElementById('zoom-badge'),
  toast: document.getElementById('toast'),
  topbar: document.getElementById('reader-topbar'),
  bottombar: document.getElementById('reader-bottombar')
};

// ---------- Estado ----------
const state = {
  currentParserWrapper: null, // { parser, type }
  pageFlip: null,
  currentComicId: null,
  focusMode: false,
  focusRegions: [],
  focusIndex: -1,
  readingDirection: 'ltr', // 'ltr' (ocidental) | 'rtl' (oriental/mangá)
  flip3D: true,
  zoom: { scale: 1, min: 1, max: 5, tx: 0, ty: 0 },
  suppressClickUntil: 0,
  tapTimer: null,
  lastTapTime: 0,
  lastTapX: 0,
  lastTapY: 0
};

function isLandscapeDesktop() {
  return window.innerWidth >= 900 && window.innerWidth > window.innerHeight;
}

// ===================== TOAST =====================
function showToast(msg, ms = 2500) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.toast.hidden = true; }, ms);
}

// ===================== ESTANTE =====================
async function renderShelf() {
  const comics = await Storage.getAllComics();
  el.shelfGrid.innerHTML = '';
  for (const comic of comics) {
    el.shelfGrid.appendChild(buildShelfItem(comic));
  }
}

function buildShelfItem(comic) {
  const item = document.createElement('div');
  item.className = 'shelf-item';

  const cover = document.createElement('div');
  cover.className = 'shelf-item-cover';

  if (comic.coverBlob) {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(comic.coverBlob);
    img.onload = () => URL.revokeObjectURL(img.src);
    cover.appendChild(img);
  }

  const progress = document.createElement('div');
  progress.className = 'shelf-item-progress';
  const fill = document.createElement('div');
  fill.className = 'shelf-item-progress-fill';
  const pct = comic.totalPages ? Math.round(((comic.lastPage + 1) / comic.totalPages) * 100) : 0;
  fill.style.width = `${pct}%`;
  progress.appendChild(fill);
  cover.appendChild(progress);

  const del = document.createElement('button');
  del.className = 'shelf-item-delete';
  del.textContent = '×';
  del.setAttribute('aria-label', 'Remover HQ');
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    await Storage.deleteComic(comic.id);
    await renderShelf();
  });
  cover.appendChild(del);

  const name = document.createElement('div');
  name.className = 'shelf-item-name';
  name.textContent = comic.name;

  item.appendChild(cover);
  item.appendChild(name);
  item.addEventListener('click', () => openComic(comic.id));
  return item;
}

// ===================== UPLOAD =====================
function setupUpload() {
  el.fileInput.addEventListener('change', (e) => {
    handleFiles(Array.from(e.target.files || []));
    el.fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropZone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropZone.classList.remove('drag-over');
    });
  });
  el.dropZone.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files || []);
    handleFiles(files);
  });

  // Permite soltar em qualquer lugar da estante, não só na drop-zone.
  el.shelfView.addEventListener('dragover', (e) => e.preventDefault());
  el.shelfView.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) handleFiles(files);
  });
}

async function handleFiles(files) {
  const valid = files.filter((f) => /\.(pdf|cbz|cbs|cbr|zip|rar)$/i.test(f.name));
  if (valid.length === 0) {
    showToast('Nenhum arquivo suportado (.pdf, .cbz, .cbs, .cbr).');
    return;
  }
  for (const file of valid) {
    await importFile(file);
  }
  await renderShelf();
}

async function importFile(file) {
  // Checagem preventiva de espaço: evita processar o arquivo inteiro (parse
  // pesado de CBZ/CBR/PDF) só para descobrir no final que não cabe no disco.
  const estimate = await getStorageEstimate();
  if (estimate && estimate.available < file.size * 1.15) {
    showToast(
      `Espaço insuficiente para "${file.name}" (${formatBytes(file.size)}). ` +
      `Libere espaço ou remova outras HQs da estante.`,
      5000
    );
    return;
  }

  showToast(`Importando ${file.name}…`);
  let parser = null;
  try {
    const created = await createParser(file);
    parser = created.parser;
    const type = created.type;
    const coverBlob = await parser.getCoverBlob();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    await Storage.saveComic({
      id,
      name: file.name.replace(/\.[^.]+$/, ''),
      type,
      fileBlob: file,
      coverBlob,
      totalPages: parser.totalPages,
      lastPage: 0,
      addedAt: Date.now()
    });
  } catch (err) {
    console.error(err);
    showToast(`Erro ao importar ${file.name}: ${err.message || 'formato inválido'}`, 5000);
  } finally {
    parser?.destroy();
  }
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ===================== LEITOR =====================
async function openComic(id) {
  const comic = await Storage.getComic(id);
  if (!comic) return;

  switchView('reader');
  state.currentComicId = id;
  el.readerTitle.textContent = comic.name;
  el.loadingIndicator.hidden = false;
  el.progressText.textContent = 'Carregando… 0%';

  try {
    const { parser, type } = await createParser(comic.fileBlob, (pct) => {
      el.progressText.textContent = `Carregando… ${Math.round(pct)}%`;
    });

    state.currentParserWrapper = { parser, type };

    if (!parser.totalPages || parser.totalPages < 1) {
      throw new Error('Arquivo não contém páginas legíveis.');
    }

    const doublePageDefault = await Storage.getPref('doublePage', isLandscapeDesktop());
    const readingDirection = await Storage.getPref('readingDirection', 'ltr');
    const flip3D = await Storage.getPref('pageFlip3D', true);
    state.readingDirection = readingDirection === 'rtl' ? 'rtl' : 'ltr';
    state.flip3D = flip3D !== false;

    state.pageFlip = new PageFlip(el.flipContainer, state.currentParserWrapper, {
      initialPage: Math.min(comic.lastPage || 0, parser.totalPages - 1),
      doublePage: doublePageDefault,
      enable3D: state.flip3D,
      readingDirection: state.readingDirection,
      onPageChange: onPageChange
    });

    el.pageSlider.max = String(parser.totalPages);
    el.pageSlider.value = String(state.pageFlip.currentPage + 1);
    setDoubleButtonState(doublePageDefault);
    applyReadingDirectionUI(state.readingDirection);
    applyFlip3DUI(state.flip3D);

    // Timeout de segurança: a 1ª renderização de página pode travar (ex.:
    // worker do PDF.js engasgado) sem lançar exceção. Depois de 40s sem
    // concluir, mostramos erro em vez de deixar o spinner preso para sempre.
    let renderTimeoutId = null;
    try {
      await Promise.race([
        state.pageFlip.render(),
        new Promise((_, reject) => {
          renderTimeoutId = setTimeout(
            () => reject(new Error('Tempo esgotado ao renderizar a página.')),
            40000
          );
        })
      ]);
    } finally {
      clearTimeout(renderTimeoutId);
    }

    el.loadingIndicator.hidden = true;
    resetZoom(false);
    setBarsVisible(false);
  } catch (err) {
    console.error(err);
    el.loadingIndicator.hidden = true;
    showToast(`Erro ao abrir: ${err.message || 'formato inválido'}`, 5000);
    switchView('shelf');
  }
}

function onPageChange(currentPage, totalPages) {
  el.readerPageIndicator.textContent = `${currentPage + 1} / ${totalPages}`;
  el.pageSlider.value = String(currentPage + 1);
  if (state.currentComicId) {
    Storage.updateLastPage(state.currentComicId, currentPage);
  }
  if (state.focusMode) {
    exitFocusMode(false);
  }
  resetZoom(false);
}

function switchView(view) {
  el.shelfView.classList.toggle('active', view === 'shelf');
  el.readerView.classList.toggle('active', view === 'reader');
  if (view === 'shelf') {
    closeComic();
    renderShelf();
  }
}

function closeComic() {
  if (state.pageFlip) {
    state.pageFlip.destroy();
    state.pageFlip = null;
  }
  if (state.currentParserWrapper) {
    state.currentParserWrapper.parser.destroy();
    state.currentParserWrapper = null;
  }
  state.currentComicId = null;
  clearTimeout(state.tapTimer);
  state.tapTimer = null;
  resetZoom(false);
  exitFocusMode(false);
}

// ===================== CONTROLES DO LEITOR =====================
function setDoubleButtonState(isDouble) {
  el.btnSingle.classList.toggle('active', !isDouble);
  el.btnDouble.classList.toggle('active', isDouble);
}

function applyReadingDirectionUI(dir) {
  const isRtl = dir === 'rtl';
  el.btnDirLtr.classList.toggle('active', !isRtl);
  el.btnDirRtl.classList.toggle('active', isRtl);
  el.pageSlider.dir = isRtl ? 'rtl' : 'ltr';
  el.navPrev.setAttribute('aria-label', isRtl ? 'Próxima página' : 'Página anterior');
  el.navNext.setAttribute('aria-label', isRtl ? 'Página anterior' : 'Próxima página');
}

function applyFlip3DUI(enabled) {
  el.toggleFlip3D.checked = !!enabled;
}

function setSettingsOpen(open) {
  el.settingsPanel.hidden = !open;
  el.btnSettings.classList.toggle('active', open);
  el.btnSettings.setAttribute('aria-expanded', String(open));
}

async function setReadingDirection(dir) {
  const normalized = dir === 'rtl' ? 'rtl' : 'ltr';
  state.readingDirection = normalized;
  applyReadingDirectionUI(normalized);
  state.pageFlip?.setReadingDirection(normalized);
  await Storage.setPref('readingDirection', normalized);
}

async function setFlip3D(enabled) {
  state.flip3D = !!enabled;
  applyFlip3DUI(state.flip3D);
  state.pageFlip?.setEnable3D(state.flip3D);
  await Storage.setPref('pageFlip3D', state.flip3D);
}

function goForwardOrFocus() {
  if (state.focusMode) advanceFocus();
  else state.pageFlip?.next();
}

function goBackward() {
  if (!state.focusMode) state.pageFlip?.prev();
}

function setupReaderControls() {
  el.btnBack.addEventListener('click', () => switchView('shelf'));

  el.navPrev.addEventListener('click', () => {
    if (Date.now() < state.suppressClickUntil || state.zoom.scale > 1.01) return;
    if (state.readingDirection === 'rtl') goForwardOrFocus();
    else goBackward();
  });
  el.navNext.addEventListener('click', () => {
    if (Date.now() < state.suppressClickUntil || state.zoom.scale > 1.01) return;
    if (state.readingDirection === 'rtl') goBackward();
    else goForwardOrFocus();
  });

  el.pageSlider.addEventListener('input', () => {
    const target = parseInt(el.pageSlider.value, 10) - 1;
    state.pageFlip?.goTo(target, { animate: false });
  });

  el.btnSingle.addEventListener('click', () => toggleDoublePage(false));
  el.btnDouble.addEventListener('click', () => toggleDoublePage(true));
  el.btnFocus.addEventListener('click', () => toggleFocusMode());
  el.btnFullscreen.addEventListener('click', toggleFullscreen);
  el.btnSettings.addEventListener('click', (e) => {
    e.stopPropagation();
    setSettingsOpen(el.settingsPanel.hidden);
  });
  el.btnDirLtr.addEventListener('click', () => setReadingDirection('ltr'));
  el.btnDirRtl.addEventListener('click', () => setReadingDirection('rtl'));
  el.toggleFlip3D.addEventListener('change', () => setFlip3D(el.toggleFlip3D.checked));
  el.zoomBadge.addEventListener('click', (e) => {
    e.stopPropagation();
    resetZoom(true);
  });

  window.addEventListener('resize', () => {
    if (state.zoom.scale > 1) {
      clampZoom();
      applyZoom(false);
    }
  });

  setupStageGestures();
}

async function toggleDoublePage(isDouble) {
  if (!state.pageFlip) return;
  state.pageFlip.setDoublePage(isDouble);
  setDoubleButtonState(isDouble);
  await Storage.setPref('doublePage', isDouble);
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

// ---------- Modo Imersivo (menu só alterna no clique central) ----------
function setBarsVisible(visible) {
  el.readerView.classList.toggle('immersive', !visible);
  if (!visible) setSettingsOpen(false);
}
function toggleBars() {
  const willShow = el.readerView.classList.contains('immersive');
  setBarsVisible(willShow);
}

// ---------- Modo Foco (spotlight em balões) ----------
async function toggleFocusMode() {
  if (state.focusMode) {
    exitFocusMode(true);
    return;
  }
  const currentNode = el.flipContainer.querySelector('[data-page-index]');
  if (!currentNode) return;

  el.btnFocus.classList.add('active');
  showToast('Detectando balões…', 1200);
  const regions = await detectRegions(currentNode);
  if (regions.length === 0) {
    showToast('Nenhum balão detectado nesta página.');
    el.btnFocus.classList.remove('active');
    return;
  }
  state.focusMode = true;
  state.focusRegions = regions;
  state.focusIndex = 0;
  state.focusSourceNode = currentNode;
  applyCurrentSpotlight();
}

function applyCurrentSpotlight() {
  const region = state.focusRegions[state.focusIndex];
  const rect = el.flipContainer.getBoundingClientRect();
  applySpotlight(el.spotlightOverlay, rect, region);
}

function advanceFocus() {
  if (state.focusIndex < state.focusRegions.length - 1) {
    state.focusIndex++;
    applyCurrentSpotlight();
  } else {
    exitFocusMode(false);
    state.pageFlip?.next();
  }
}

function exitFocusMode(resetButton) {
  state.focusMode = false;
  state.focusRegions = [];
  state.focusIndex = -1;
  el.spotlightOverlay.hidden = true;
  el.spotlightOverlay.style.clipPath = '';
  if (resetButton) el.btnFocus.classList.remove('active');
  else el.btnFocus.classList.remove('active');
}

// ---------- Zoom, Pan e Swipe no palco do leitor ----------
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getContentUnscaledSize() {
  const nodes = Array.from(el.flipContainer.querySelectorAll('[data-page-index]'));
  if (!nodes.length) {
    return { w: el.readerStage.clientWidth, h: el.readerStage.clientHeight };
  }
  let w = 0;
  let h = 0;
  for (const node of nodes) {
    w += node.offsetWidth || 0;
    h = Math.max(h, node.offsetHeight || 0);
  }
  return { w, h };
}

function clampZoom() {
  const z = state.zoom;
  z.scale = clamp(z.scale, z.min, z.max);
  if (z.scale <= 1.01) {
    z.scale = 1;
    z.tx = 0;
    z.ty = 0;
    return;
  }
  const stageW = el.readerStage.clientWidth;
  const stageH = el.readerStage.clientHeight;
  const { w, h } = getContentUnscaledSize();
  const maxTx = Math.max(0, (w * z.scale - stageW) / 2);
  const maxTy = Math.max(0, (h * z.scale - stageH) / 2);
  z.tx = clamp(z.tx, -maxTx, maxTx);
  z.ty = clamp(z.ty, -maxTy, maxTy);
}

function applyZoom(animate = false) {
  const z = state.zoom;
  const zoomed = z.scale > 1.01;
  el.flipContainer.style.transition = animate ? 'transform 0.2s ease-out' : 'none';
  el.flipContainer.style.transform = zoomed
    ? `translate3d(${z.tx}px, ${z.ty}px, 0) scale(${z.scale})`
    : '';
  el.readerStage.classList.toggle('is-zoomed', zoomed);
  el.zoomBadge.hidden = !zoomed;
  if (zoomed) {
    el.zoomBadge.textContent = `${z.scale.toFixed(1)}×`;
  }
}

function resetZoom(animate = false) {
  state.zoom.scale = 1;
  state.zoom.tx = 0;
  state.zoom.ty = 0;
  el.readerStage.classList.remove('is-dragging');
  applyZoom(animate);
}

function zoomAtPoint(nextScale, clientX, clientY, animate = false) {
  const z = state.zoom;
  const rect = el.readerStage.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const targetScale = clamp(nextScale, z.min, z.max);
  if (targetScale <= 1.01) {
    resetZoom(animate);
    return;
  }
  const ox = clientX - cx;
  const oy = clientY - cy;
  const px = (ox - z.tx) / z.scale;
  const py = (oy - z.ty) / z.scale;
  z.scale = targetScale;
  z.tx = ox - px * targetScale;
  z.ty = oy - py * targetScale;
  clampZoom();
  applyZoom(animate);
}

function zoomByStep(factor) {
  const rect = el.readerStage.getBoundingClientRect();
  zoomAtPoint(state.zoom.scale * factor, rect.left + rect.width / 2, rect.top + rect.height / 2, true);
}

function touchDistance(a, b) {
  return Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
}

function touchMidpoint(a, b) {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

function setupStageGestures() {
  // Garante que a lupa antiga permaneça sempre escondida.
  if (el.magnifier) el.magnifier.style.display = 'none';

  // --- Touch: swipe (1 dedo sem zoom), pan (1 dedo com zoom) e pinch (2 dedos) ---
  let single = null;
  let pinch = null;

  const beginPinch = (t0, t1) => {
    const rect = el.readerStage.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const mid = touchMidpoint(t0, t1);
    pinch = {
      startDist: Math.max(1, touchDistance(t0, t1)),
      startScale: state.zoom.scale,
      anchorPx: (mid.x - cx - state.zoom.tx) / state.zoom.scale,
      anchorPy: (mid.y - cy - state.zoom.ty) / state.zoom.scale,
      cx,
      cy
    };
    single = null;
  };

  el.readerStage.addEventListener('touchstart', (e) => {
    if (e.target.closest('.reader-bar') || e.target.closest('.zoom-badge') || e.target.closest('.loading-indicator')) {
      return;
    }
    if (e.touches.length === 2) {
      beginPinch(e.touches[0], e.touches[1]);
      return;
    }
    if (e.touches.length === 1) {
      const t = e.touches[0];
      single = {
        startX: t.clientX,
        startY: t.clientY,
        lastX: t.clientX,
        lastY: t.clientY,
        startTx: state.zoom.tx,
        startTy: state.zoom.ty,
        moved: false,
        startedZoomed: state.zoom.scale > 1.01
      };
    }
  }, { passive: true });

  el.readerStage.addEventListener('touchmove', (e) => {
    if (pinch && e.touches.length >= 2) {
      e.preventDefault();
      const mid = touchMidpoint(e.touches[0], e.touches[1]);
      const dist = Math.max(1, touchDistance(e.touches[0], e.touches[1]));
      const nextScale = clamp(pinch.startScale * (dist / pinch.startDist), state.zoom.min, state.zoom.max);
      state.zoom.scale = nextScale;
      state.zoom.tx = (mid.x - pinch.cx) - pinch.anchorPx * nextScale;
      state.zoom.ty = (mid.y - pinch.cy) - pinch.anchorPy * nextScale;
      clampZoom();
      applyZoom(false);
      return;
    }
    if (single && e.touches.length === 1) {
      const t = e.touches[0];
      const dx = t.clientX - single.startX;
      const dy = t.clientY - single.startY;
      single.lastX = t.clientX;
      single.lastY = t.clientY;
      if (Math.hypot(dx, dy) > 10) {
        single.moved = true;
      }
      if (state.zoom.scale > 1.01) {
        e.preventDefault();
        state.zoom.tx = single.startTx + dx;
        state.zoom.ty = single.startTy + dy;
        clampZoom();
        applyZoom(false);
      }
    }
  }, { passive: false });

  const onTouchEnd = (e) => {
    if (pinch) {
      if (e.touches.length < 2) {
        pinch = null;
        state.suppressClickUntil = Date.now() + 450;
        if (e.touches.length === 1) {
          const t = e.touches[0];
          single = {
            startX: t.clientX,
            startY: t.clientY,
            lastX: t.clientX,
            lastY: t.clientY,
            startTx: state.zoom.tx,
            startTy: state.zoom.ty,
            moved: true,
            startedZoomed: state.zoom.scale > 1.01
          };
        }
      }
      return;
    }
    if (!single || e.touches.length > 0) return;

    const endTouch = e.changedTouches && e.changedTouches[0];
    const endX = endTouch ? endTouch.clientX : single.lastX;
    const endY = endTouch ? endTouch.clientY : single.lastY;
    const dx = endX - single.startX;
    const dy = endY - single.startY;
    const wasMoved = single.moved;
    const wasZoomed = single.startedZoomed || state.zoom.scale > 1.01;
    single = null;

    if (wasZoomed) {
      if (wasMoved) state.suppressClickUntil = Date.now() + 450;
      return;
    }

    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.15) {
      state.suppressClickUntil = Date.now() + 450;
      const swipedLeft = dx < 0;
      const isRtl = state.readingDirection === 'rtl';
      if ((swipedLeft && !isRtl) || (!swipedLeft && isRtl)) {
        goForwardOrFocus();
      } else {
        goBackward();
      }
    }
  };
  el.readerStage.addEventListener('touchend', onTouchEnd, { passive: true });
  el.readerStage.addEventListener('touchcancel', () => {
    pinch = null;
    single = null;
  }, { passive: true });

  // --- Mouse / Trackpad: zoom com scroll/pinch e arraste quando com zoom ---
  el.readerStage.addEventListener('wheel', (e) => {
    if (!el.readerView.classList.contains('active')) return;
    if (e.target.closest('.reader-bar') || e.target.closest('.loading-indicator')) return;
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025));
    zoomAtPoint(state.zoom.scale * factor, e.clientX, e.clientY, false);
  }, { passive: false });

  let mousePan = null;
  el.readerStage.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || state.zoom.scale <= 1.01) return;
    if (e.target.closest('.reader-bar') || e.target.closest('.zoom-badge') || e.target.closest('.loading-indicator')) {
      return;
    }
    e.preventDefault();
    mousePan = {
      startX: e.clientX,
      startY: e.clientY,
      startTx: state.zoom.tx,
      startTy: state.zoom.ty,
      moved: false
    };
    el.readerStage.classList.add('is-dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!mousePan) return;
    const dx = e.clientX - mousePan.startX;
    const dy = e.clientY - mousePan.startY;
    if (Math.hypot(dx, dy) > 6) mousePan.moved = true;
    state.zoom.tx = mousePan.startTx + dx;
    state.zoom.ty = mousePan.startTy + dy;
    clampZoom();
    applyZoom(false);
  });
  window.addEventListener('mouseup', () => {
    if (!mousePan) return;
    if (mousePan.moved) state.suppressClickUntil = Date.now() + 300;
    mousePan = null;
    el.readerStage.classList.remove('is-dragging');
  });

  // --- Clique/toque no centro: 1 toque alterna menu, 2 toques alterna zoom ---
  el.readerStage.addEventListener('click', (e) => {
    if (Date.now() < state.suppressClickUntil) return;
    if (
      e.target.closest('.nav-zone') ||
      e.target.closest('.reader-bar') ||
      e.target.closest('.reader-settings-panel') ||
      e.target.closest('.zoom-badge') ||
      e.target.closest('.loading-indicator')
    ) {
      return;
    }
    const now = Date.now();
    const isDoubleTap =
      now - state.lastTapTime < 260 &&
      Math.hypot(e.clientX - state.lastTapX, e.clientY - state.lastTapY) < 32;

    if (isDoubleTap) {
      clearTimeout(state.tapTimer);
      state.tapTimer = null;
      state.lastTapTime = 0;
      if (state.zoom.scale > 1.05) resetZoom(true);
      else zoomAtPoint(2.5, e.clientX, e.clientY, true);
      return;
    }

    state.lastTapTime = now;
    state.lastTapX = e.clientX;
    state.lastTapY = e.clientY;
    clearTimeout(state.tapTimer);
    state.tapTimer = setTimeout(() => {
      state.tapTimer = null;
      toggleBars();
    }, 230);
  });
}

// ===================== ATALHOS DE TECLADO =====================
function setupKeyboardShortcuts() {
  window.addEventListener('keydown', (e) => {
    if (!el.readerView.classList.contains('active')) return;

    switch (e.key) {
      case 'ArrowRight':
        if (state.readingDirection === 'rtl') goBackward();
        else goForwardOrFocus();
        break;
      case 'ArrowLeft':
        if (state.readingDirection === 'rtl') goForwardOrFocus();
        else goBackward();
        break;
      case ' ':
        e.preventDefault();
        goForwardOrFocus();
        break;
      case '+':
      case '=':
        zoomByStep(1.25);
        break;
      case '-':
        zoomByStep(0.8);
        break;
      case '0':
        resetZoom(true);
        break;
      case 'f':
      case 'F':
        toggleFullscreen();
        break;
      case 'z':
      case 'Z':
        toggleFocusMode();
        break;
      case 'd':
      case 'D':
        toggleDoublePage(!state.pageFlip?.doublePage);
        break;
      case 'Escape':
        if (state.focusMode) exitFocusMode(true);
        else if (state.zoom.scale > 1.01) resetZoom(true);
        else setBarsVisible(false);
        break;
    }
  });
}

// ===================== INIT =====================
function init() {
  setupUpload();
  setupReaderControls();
  setupKeyboardShortcuts();
  renderShelf();
}

init();
