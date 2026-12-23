// app.js — Orquestrador: estado da aplicação, navegação entre estante/leitor,
// atalhos de teclado, registro do Service Worker e ligação dos módulos.

import { Storage, getStorageEstimate } from './storage.js';
import { createParser } from './fileParser.js';
import { PageFlip } from './pageFlip.js';
import { detectRegions, applySpotlight, updateMagnifier } from './bubbleDetector.js';

// ---------- Registro do Service Worker ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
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
  pageSlider: document.getElementById('page-slider'),
  navPrev: document.getElementById('nav-prev'),
  navNext: document.getElementById('nav-next'),
  spotlightOverlay: document.getElementById('spotlight-overlay'),
  magnifier: document.getElementById('magnifier'),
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
  immersiveTimer: null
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

    state.pageFlip = new PageFlip(el.flipContainer, state.currentParserWrapper, {
      initialPage: Math.min(comic.lastPage || 0, parser.totalPages - 1),
      doublePage: doublePageDefault,
      onPageChange: onPageChange
    });

    el.pageSlider.max = String(parser.totalPages);
    el.pageSlider.value = String(state.pageFlip.currentPage + 1);
    setDoubleButtonState(doublePageDefault);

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
    startImmersiveTimer();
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
  exitFocusMode(false);
}

// ===================== CONTROLES DO LEITOR =====================
function setDoubleButtonState(isDouble) {
  el.btnSingle.classList.toggle('active', !isDouble);
  el.btnDouble.classList.toggle('active', isDouble);
}

function setupReaderControls() {
  el.btnBack.addEventListener('click', () => switchView('shelf'));

  el.navPrev.addEventListener('click', () => state.pageFlip?.prev());
  el.navNext.addEventListener('click', () => {
    if (state.focusMode) advanceFocus();
    else state.pageFlip?.next();
  });

  el.pageSlider.addEventListener('input', () => {
    const target = parseInt(el.pageSlider.value, 10) - 1;
    state.pageFlip?.goTo(target);
  });

  el.btnSingle.addEventListener('click', () => toggleDoublePage(false));
  el.btnDouble.addEventListener('click', () => toggleDoublePage(true));
  el.btnFocus.addEventListener('click', () => toggleFocusMode());
  el.btnFullscreen.addEventListener('click', toggleFullscreen);

  el.readerStage.addEventListener('mousemove', resetImmersiveTimer);
  el.readerStage.addEventListener('touchstart', resetImmersiveTimer, { passive: true });
  el.readerStage.addEventListener('click', resetImmersiveTimer);

  setupMagnifier();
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

// ---------- Modo Imersivo ----------
function startImmersiveTimer() {
  clearTimeout(state.immersiveTimer);
  state.immersiveTimer = setTimeout(() => {
    el.readerView.classList.add('immersive');
  }, 2000);
}
function resetImmersiveTimer() {
  el.readerView.classList.remove('immersive');
  startImmersiveTimer();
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

// ---------- Lupa manual (fallback) ----------
function setupMagnifier() {
  let holding = false;
  let holdTimer = null;

  const start = (clientX, clientY) => {
    const node = el.flipContainer.querySelector('[data-page-index]');
    if (!node) return;
    holding = true;
    el.magnifier.style.display = 'block';
    updateLens(clientX, clientY, node);
  };
  const updateLens = (clientX, clientY, node) => {
    const rect = node.getBoundingClientRect();
    updateMagnifier(el.magnifier, node, rect, clientX, clientY);
  };
  const end = () => {
    holding = false;
    el.magnifier.style.display = 'none';
    clearTimeout(holdTimer);
  };

  el.readerStage.addEventListener('mousedown', (e) => {
    if (e.target.closest('.nav-zone') || e.target.closest('.reader-bar')) return;
    holdTimer = setTimeout(() => start(e.clientX, e.clientY), 350);
  });
  el.readerStage.addEventListener('mousemove', (e) => {
    if (holding) {
      const node = el.flipContainer.querySelector('[data-page-index]');
      if (node) updateLens(e.clientX, e.clientY, node);
    }
  });
  window.addEventListener('mouseup', () => { clearTimeout(holdTimer); end(); });

  el.readerStage.addEventListener('touchstart', (e) => {
    if (e.target.closest('.nav-zone') || e.target.closest('.reader-bar')) return;
    const t = e.touches[0];
    holdTimer = setTimeout(() => start(t.clientX, t.clientY), 350);
  }, { passive: true });
  el.readerStage.addEventListener('touchmove', (e) => {
    if (holding) {
      const t = e.touches[0];
      const node = el.flipContainer.querySelector('[data-page-index]');
      if (node) updateLens(t.clientX, t.clientY, node);
    }
  }, { passive: true });
  el.readerStage.addEventListener('touchend', () => { clearTimeout(holdTimer); end(); });
}

// ===================== ATALHOS DE TECLADO =====================
function setupKeyboardShortcuts() {
  window.addEventListener('keydown', (e) => {
    if (!el.readerView.classList.contains('active')) return;
    resetImmersiveTimer();

    switch (e.key) {
      case 'ArrowRight':
        if (state.focusMode) advanceFocus();
        else state.pageFlip?.next();
        break;
      case 'ArrowLeft':
        if (!state.focusMode) state.pageFlip?.prev();
        break;
      case ' ':
        e.preventDefault();
        if (state.focusMode) advanceFocus();
        else state.pageFlip?.next();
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
