// app.js — Orquestrador: estante com pesquisa/filtros/organização por
// editora/categoria/tipo, menu inferior glassmorphism, leitor com zoom/pan,
// animação 3D interativa e camada LibraryRepository pronta para banco remoto.

import { LibraryRepository } from './libraryRepository.js?v=9';
import {
  createParser,
  SUPPORTED_EXTENSIONS_RE,
  UNSUPPORTED_COMIC_RE,
  getDisplayFormat
} from './fileParser.js?v=9';
import { fetchComicMetadata } from './metadataService.js?v=9';
import { PageFlip } from './pageFlip.js?v=9';
import { detectRegions, applySpotlight } from './bubbleDetector.js?v=9';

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
window.addEventListener('unhandledrejection', (event) => {
  console.error('Erro não tratado:', event.reason);
  const loadingEl = document.getElementById('loading-indicator');
  if (loadingEl && !loadingEl.hidden) loadingEl.hidden = true;
  showToast(`Erro inesperado: ${event.reason?.message || event.reason}`, 6000);
});
window.addEventListener('error', (event) => {
  console.error('Erro global:', event.error || event.message);
});

// ---------- Elementos ----------
const el = {
  // Estante
  shelfView: document.getElementById('shelf-view'),
  shelfCount: document.getElementById('shelf-count'),
  btnSyncMeta: document.getElementById('btn-sync-meta'),
  librarySourceLabel: document.getElementById('library-source-label'),
  shelfSearch: document.getElementById('shelf-search'),
  shelfSearchClear: document.getElementById('shelf-search-clear'),
  filterKindChips: document.getElementById('filter-kind-chips'),
  filterPublisher: document.getElementById('filter-publisher'),
  filterCategory: document.getElementById('filter-category'),
  filterGroup: document.getElementById('filter-group'),
  shelfGrid: document.getElementById('shelf-grid'),
  shelfEmpty: document.getElementById('shelf-empty'),
  shelfEmptyTitle: document.getElementById('shelf-empty-title'),
  shelfEmptySub: document.getElementById('shelf-empty-sub'),

  // Drag overlay & bottom menu / sheets
  dragOverlay: document.getElementById('drag-overlay'),
  sheetBackdrop: document.getElementById('sheet-backdrop'),
  uploadSheet: document.getElementById('upload-sheet'),
  btnOpenUpload: document.getElementById('btn-open-upload'),
  btnCloseUpload: document.getElementById('btn-close-upload'),
  btnFocusSearch: document.getElementById('btn-focus-search'),
  dropZone: document.getElementById('drop-zone'),
  fileInput: document.getElementById('file-input'),
  storageLabel: document.getElementById('storage-label'),
  storageUsage: document.getElementById('storage-usage'),
  storageBarFill: document.getElementById('storage-bar-fill'),

  // Sheet de detalhes / metadados
  infoSheet: document.getElementById('comic-info-sheet'),
  btnCloseInfo: document.getElementById('btn-close-info'),
  infoForm: document.getElementById('comic-info-form'),
  infoName: document.getElementById('info-name'),
  infoKind: document.getElementById('info-kind'),
  infoYear: document.getElementById('info-year'),
  infoPublisher: document.getElementById('info-publisher'),
  infoCategories: document.getElementById('info-categories'),
  infoAuthor: document.getElementById('info-author'),
  infoMetaSource: document.getElementById('info-meta-source'),
  btnFetchMeta: document.getElementById('btn-fetch-meta'),
  btnSaveInfo: document.getElementById('btn-save-info'),
  btnDeleteComic: document.getElementById('btn-delete-comic'),

  // Leitor
  readerView: document.getElementById('reader-view'),
  loadingIndicator: document.getElementById('loading-indicator'),
  progressText: document.getElementById('progress-text'),
  flipContainer: document.getElementById('flip-container'),
  readerTitle: document.getElementById('reader-title'),
  readerSubtitle: document.getElementById('reader-subtitle'),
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
  comics: [],
  filters: {
    query: '',
    kind: '',
    publisher: '',
    category: '',
    group: 'recent'
  },
  editingComicId: null,
  deleteArmedId: null,
  dragDepth: 0,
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

function normalizeSearchText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ===================== TOAST =====================
function showToast(msg, ms = 2800) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.toast.hidden = true; }, ms);
}

// ===================== SHEETS (UPLOAD & DETALHES) =====================
function closeAllSheets() {
  el.uploadSheet.hidden = true;
  el.infoSheet.hidden = true;
  el.sheetBackdrop.hidden = true;
  el.btnOpenUpload.setAttribute('aria-expanded', 'false');
  state.editingComicId = null;
  state.deleteArmedId = null;
  el.btnDeleteComic.textContent = 'Remover da estante';
}

function openUploadSheet() {
  el.infoSheet.hidden = true;
  el.uploadSheet.hidden = false;
  el.sheetBackdrop.hidden = false;
  el.btnOpenUpload.setAttribute('aria-expanded', 'true');
  refreshStorageInfo();
}

function openInfoSheet(comic) {
  el.uploadSheet.hidden = true;
  el.infoSheet.hidden = false;
  el.sheetBackdrop.hidden = false;
  el.btnOpenUpload.setAttribute('aria-expanded', 'false');

  state.editingComicId = comic.id;
  state.deleteArmedId = null;
  el.infoName.value = comic.name || '';
  el.infoKind.value = comic.kind || '';
  el.infoYear.value = comic.year || '';
  el.infoPublisher.value = comic.publisher || '';
  el.infoCategories.value = (comic.categories || []).join(', ');
  el.infoAuthor.value = comic.author || '';
  el.btnDeleteComic.textContent = 'Remover da estante';

  const sourceLabels = {
    anilist: 'Fonte: AniList',
    jikan: 'Fonte: MyAnimeList (Jikan)',
    openlibrary: 'Fonte: Open Library',
    manual: 'Editado manualmente'
  };
  el.infoMetaSource.textContent = comic.metadataSource ? (sourceLabels[comic.metadataSource] || '') : '';
}

async function refreshStorageInfo() {
  el.storageLabel.textContent = LibraryRepository.getLabel();
  el.librarySourceLabel.textContent = LibraryRepository.getMode() === 'remote' ? 'Nuvem' : 'Local';

  const estimate = await LibraryRepository.getEstimate();
  if (!estimate || !estimate.quota) {
    el.storageUsage.textContent = 'Pronto para banco remoto';
    el.storageBarFill.style.width = '0%';
    return;
  }
  const pct = Math.min(100, Math.round((estimate.usage / estimate.quota) * 100));
  el.storageUsage.textContent = `${formatBytes(estimate.usage)} / ${formatBytes(estimate.quota)}`;
  el.storageBarFill.style.width = `${pct}%`;
}

let _enriching = false;

function isComicUnclassified(comic) {
  return !comic.kind && !comic.publisher && (!comic.categories || comic.categories.length === 0);
}

function updateSyncMetaButton() {
  const pendingCount = state.comics.filter(isComicUnclassified).length;
  el.btnSyncMeta.hidden = pendingCount === 0;
  if (!_enriching) {
    el.btnSyncMeta.disabled = false;
    el.btnSyncMeta.querySelector('span').textContent = pendingCount > 0 ? `↻ Identificar (${pendingCount})` : '↻ Identificar';
  }
}

async function enrichPendingComics({ force = false } = {}) {
  if (_enriching) return;
  const candidates = state.comics.filter((c) => {
    if (!isComicUnclassified(c)) return false;
    if (c.metadataSource === 'manual') return false;
    if (!force && c.metadataCheckedAt) return false;
    return true;
  });
  if (candidates.length === 0) {
    if (force) showToast('Todas as HQs já estão identificadas.');
    return;
  }

  _enriching = true;
  el.btnSyncMeta.disabled = true;
  el.btnSyncMeta.hidden = false;
  let updatedCount = 0;

  try {
    for (let i = 0; i < candidates.length; i++) {
      const comic = candidates[i];
      el.btnSyncMeta.querySelector('span').textContent = `↻ ${i + 1}/${candidates.length}…`;
      const meta = await fetchComicMetadata(comic.name).catch(() => null);
      const patch = meta
        ? {
            kind: meta.kind || comic.kind || null,
            publisher: meta.publisher || comic.publisher || null,
            categories: meta.categories?.length ? meta.categories : (comic.categories || []),
            author: meta.author || comic.author || null,
            year: meta.year || comic.year || null,
            metadataSource: meta.metadataSource || null,
            metadataCheckedAt: Date.now()
          }
        : { metadataCheckedAt: Date.now() };

      const saved = await LibraryRepository.updateMetadata(comic.id, patch);
      if (saved) {
        const idx = state.comics.findIndex((c) => c.id === saved.id);
        if (idx >= 0) state.comics[idx] = saved;
      }
      if (meta) {
        updatedCount++;
        populateFilterControls();
        renderShelfView();
      }
    }
    if (updatedCount > 0) {
      showToast(`${updatedCount} ${updatedCount === 1 ? 'HQ identificada' : 'HQs identificadas'} automaticamente!`);
    } else if (force) {
      showToast('Não encontrei novos metadados. Você pode editar em ⋯.');
    }
  } finally {
    _enriching = false;
    populateFilterControls();
    renderShelfView();
  }
}

// ===================== ESTANTE, PESQUISA E FILTROS =====================
async function refreshLibrary({ autoEnrich = true } = {}) {
  state.comics = await LibraryRepository.listComics();
  populateFilterControls();
  renderShelfView();
  if (autoEnrich) {
    enrichPendingComics({ force: false }).catch(() => {});
  }
}

function populateFilterControls() {
  const publishers = new Map(); // normKey -> { label, count }
  const categories = new Map(); // normKey -> { label, count }
  const kinds = new Map();      // normKey -> { label, count }

  const addValue = (map, raw) => {
    const label = String(raw || '').trim();
    if (!label) return;
    const key = normalizeSearchText(label);
    if (!key) return;
    const existing = map.get(key);
    if (existing) existing.count++;
    else map.set(key, { label, count: 1 });
  };

  for (const comic of state.comics) {
    if (comic.publisher) addValue(publishers, comic.publisher);
    if (comic.kind) addValue(kinds, comic.kind);
    const seenCats = new Set();
    for (const cat of comic.categories || []) {
      const key = normalizeSearchText(cat);
      if (key && !seenCats.has(key)) {
        seenCats.add(key);
        addValue(categories, cat);
      }
    }
  }

  // Atualiza selects preservando seleção ativa (case/accent-insensitive) e exibindo contagem.
  const fillSelect = (selectEl, placeholder, map, currentVal) => {
    const sorted = [...map.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label, 'pt-BR'));
    selectEl.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = placeholder;
    selectEl.appendChild(def);
    for (const [key, info] of sorted) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = `${info.label} (${info.count})`;
      selectEl.appendChild(opt);
    }
    const normCurrent = normalizeSearchText(currentVal);
    selectEl.value = map.has(normCurrent) ? normCurrent : '';
    return selectEl.value;
  };

  state.filters.publisher = fillSelect(el.filterPublisher, 'Editora', publishers, state.filters.publisher);
  state.filters.category = fillSelect(el.filterCategory, 'Categoria', categories, state.filters.category);

  // Chips dinâmicos de tipo com contagem.
  const chipKinds = [
    { value: '', label: 'Todos', count: state.comics.length },
    { value: 'hq', label: 'HQs', count: kinds.get('hq')?.count || 0 },
    { value: 'manga', label: 'Mangás', count: kinds.get('manga')?.count || 0 }
  ];
  if (kinds.has('manhwa')) {
    chipKinds.push({ value: 'manhwa', label: 'Manhwas', count: kinds.get('manhwa').count });
  }
  if (kinds.has('manhua')) {
    chipKinds.push({ value: 'manhua', label: 'Manhuas', count: kinds.get('manhua').count });
  }

  el.filterKindChips.innerHTML = '';
  for (const item of chipKinds) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip${state.filters.kind === item.value ? ' active' : ''}`;
    btn.dataset.kind = item.value;
    btn.textContent = item.value === '' ? item.label : `${item.label}${item.count ? ` (${item.count})` : ''}`;
    btn.addEventListener('click', () => {
      state.filters.kind = item.value;
      el.filterKindChips.querySelectorAll('.chip').forEach((c) => {
        c.classList.toggle('active', c.dataset.kind === item.value);
      });
      renderShelfView();
    });
    el.filterKindChips.appendChild(btn);
  }

  updateSyncMetaButton();
}

function getFilteredComics() {
  const q = normalizeSearchText(state.filters.query.trim());
  const { kind, publisher, category } = state.filters;

  return state.comics.filter((comic) => {
    if (kind && normalizeSearchText(comic.kind) !== kind) return false;
    if (publisher && normalizeSearchText(comic.publisher) !== publisher) return false;
    if (category) {
      const hasCat = (comic.categories || []).some((c) => normalizeSearchText(c) === category);
      if (!hasCat) return false;
    }
    if (q) {
      const haystack = normalizeSearchText([
        comic.name,
        comic.publisher,
        comic.author,
        comic.kind,
        comic.format,
        ...(comic.categories || [])
      ].filter(Boolean).join(' '));
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function renderShelfView() {
  const total = state.comics.length;
  const filtered = getFilteredComics();
  const hasFilters = !!(
    state.filters.query.trim() ||
    state.filters.kind ||
    state.filters.publisher ||
    state.filters.category
  );

  el.shelfCount.textContent = hasFilters
    ? `${filtered.length} de ${total} ${total === 1 ? 'HQ' : 'HQs'}`
    : `${total} ${total === 1 ? 'HQ' : 'HQs'}`;

  el.shelfGrid.innerHTML = '';

  if (filtered.length === 0) {
    el.shelfEmpty.hidden = false;
    if (total === 0) {
      el.shelfEmptyTitle.textContent = 'Sua estante está vazia.';
      el.shelfEmptySub.textContent = 'Toque em “Adicionar HQ” no menu inferior para importar PDF, CBZ, CBR, CBS, CB7 ou CBT.';
    } else {
      el.shelfEmptyTitle.textContent = 'Nenhum resultado encontrado.';
      el.shelfEmptySub.textContent = 'Tente outro termo de pesquisa ou limpe os filtros.';
    }
    return;
  }

  el.shelfEmpty.hidden = true;
  const group = state.filters.group;

  if (group === 'recent') {
    const list = [...filtered].sort((a, b) => (b.updatedAt || b.addedAt || 0) - (a.updatedAt || a.addedAt || 0));
    for (const comic of list) el.shelfGrid.appendChild(buildShelfItem(comic));
    return;
  }

  if (group === 'alpha') {
    const list = [...filtered].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    for (const comic of list) el.shelfGrid.appendChild(buildShelfItem(comic));
    return;
  }

  // Agrupamentos por seção: editora, categoria ou tipo.
  const buckets = new Map();
  const pushBucket = (key, comic) => {
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(comic);
  };

  for (const comic of filtered) {
    if (group === 'publisher') {
      pushBucket(comic.publisher || 'Sem editora', comic);
    } else if (group === 'kind') {
      pushBucket(comic.kind || 'Não classificado', comic);
    } else if (group === 'category') {
      const cats = comic.categories || [];
      if (cats.length === 0) pushBucket('Sem categoria', comic);
      else for (const c of cats) pushBucket(c, comic);
    }
  }

  const fallbackLabels = new Set(['Sem editora', 'Sem categoria', 'Não classificado']);
  const keys = [...buckets.keys()].sort((a, b) => {
    const aFb = fallbackLabels.has(a);
    const bFb = fallbackLabels.has(b);
    if (aFb !== bFb) return aFb ? 1 : -1;
    return a.localeCompare(b, 'pt-BR');
  });

  for (const key of keys) {
    const items = buckets.get(key).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    const header = document.createElement('div');
    header.className = 'shelf-section-header';
    const title = document.createElement('span');
    title.className = 'shelf-section-title';
    title.textContent = key;
    const count = document.createElement('span');
    count.className = 'shelf-section-count';
    count.textContent = `${items.length}`;
    header.append(title, count);
    el.shelfGrid.appendChild(header);

    for (const comic of items) el.shelfGrid.appendChild(buildShelfItem(comic));
  }
}

function buildShelfItem(comic) {
  const item = document.createElement('div');
  item.className = 'shelf-item';

  const cover = document.createElement('div');
  cover.className = 'shelf-item-cover';

  if (comic.coverUrl) {
    const img = document.createElement('img');
    img.src = comic.coverUrl;
    img.loading = 'lazy';
    img.alt = comic.name;
    cover.appendChild(img);
  } else if (comic.coverBlob) {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(comic.coverBlob);
    img.onload = () => URL.revokeObjectURL(img.src);
    img.alt = comic.name;
    cover.appendChild(img);
  }

  const badge = document.createElement('span');
  badge.className = 'shelf-item-badge';
  badge.textContent = comic.format || getDisplayFormat(comic.fileBlob?.name, comic.type);
  cover.appendChild(badge);

  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'shelf-item-more';
  more.textContent = '⋯';
  more.setAttribute('aria-label', `Detalhes de ${comic.name}`);
  more.title = 'Detalhes e organização';
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    openInfoSheet(comic);
  });
  cover.appendChild(more);

  const progress = document.createElement('div');
  progress.className = 'shelf-item-progress';
  const fill = document.createElement('div');
  fill.className = 'shelf-item-progress-fill';
  const pct = comic.totalPages ? Math.round(((comic.lastPage + 1) / comic.totalPages) * 100) : 0;
  fill.style.width = `${pct}%`;
  progress.appendChild(fill);
  cover.appendChild(progress);

  const metaWrap = document.createElement('div');
  metaWrap.className = 'shelf-item-meta';

  const name = document.createElement('div');
  name.className = 'shelf-item-name';
  name.textContent = comic.name;

  const subParts = [];
  if (comic.publisher) subParts.push(comic.publisher);
  else if (comic.kind) subParts.push(comic.kind);
  else if (comic.categories?.[0]) subParts.push(comic.categories[0]);
  if (comic.totalPages) {
    subParts.push(pct >= 100 ? 'Concluído' : `${(comic.lastPage || 0) + 1}/${comic.totalPages}`);
  }
  const sub = document.createElement('div');
  sub.className = 'shelf-item-sub';
  sub.textContent = subParts.join(' · ') || 'Toque para ler';

  metaWrap.append(name, sub);
  item.append(cover, metaWrap);
  item.addEventListener('click', () => openComic(comic.id));
  return item;
}

// ===================== SETUP ESTANTE / UPLOAD / DETALHES =====================
function setupShelfControls() {
  // Pesquisa
  el.shelfSearch.addEventListener('input', () => {
    state.filters.query = el.shelfSearch.value;
    el.shelfSearchClear.hidden = !el.shelfSearch.value;
    renderShelfView();
  });
  el.shelfSearchClear.addEventListener('click', () => {
    el.shelfSearch.value = '';
    state.filters.query = '';
    el.shelfSearchClear.hidden = true;
    renderShelfView();
    el.shelfSearch.focus();
  });

  // Filtros
  el.btnSyncMeta.addEventListener('click', () => enrichPendingComics({ force: true }));
  el.filterPublisher.addEventListener('change', () => {
    state.filters.publisher = el.filterPublisher.value;
    renderShelfView();
  });
  el.filterCategory.addEventListener('change', () => {
    state.filters.category = el.filterCategory.value;
    renderShelfView();
  });
  el.filterGroup.addEventListener('change', () => {
    state.filters.group = el.filterGroup.value;
    renderShelfView();
  });

  // Bottom menu glassmorphism
  el.btnOpenUpload.addEventListener('click', () => {
    if (el.uploadSheet.hidden) openUploadSheet();
    else closeAllSheets();
  });
  el.btnCloseUpload.addEventListener('click', closeAllSheets);
  el.btnCloseInfo.addEventListener('click', closeAllSheets);
  el.sheetBackdrop.addEventListener('click', closeAllSheets);
  el.btnFocusSearch.addEventListener('click', () => {
    closeAllSheets();
    el.shelfView.scrollTo({ top: 0, behavior: 'smooth' });
    el.shelfSearch.focus();
  });

  // Input de arquivo
  el.fileInput.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    el.fileInput.value = '';
    if (files.length) {
      closeAllSheets();
      handleFiles(files);
    }
  });

  // Drag & drop dentro da sheet
  ['dragenter', 'dragover'].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.dropZone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.dropZone.classList.remove('drag-over');
    });
  });
  el.dropZone.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) {
      closeAllSheets();
      handleFiles(files);
    }
  });

  // Drag & drop em qualquer lugar da estante com overlay glassmorphism
  el.shelfView.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    state.dragDepth++;
    el.dragOverlay.hidden = false;
  });
  el.shelfView.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  });
  el.shelfView.addEventListener('dragleave', () => {
    state.dragDepth = Math.max(0, state.dragDepth - 1);
    if (state.dragDepth === 0) el.dragOverlay.hidden = true;
  });
  el.shelfView.addEventListener('drop', (e) => {
    e.preventDefault();
    state.dragDepth = 0;
    el.dragOverlay.hidden = true;
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) {
      closeAllSheets();
      handleFiles(files);
    }
  });

  // Formulário de detalhes / organização
  el.infoForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = state.editingComicId;
    if (!id) return;
    const categories = el.infoCategories.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const yearVal = parseInt(el.infoYear.value, 10);

    await LibraryRepository.updateMetadata(id, {
      name: el.infoName.value.trim() || 'Sem título',
      kind: el.infoKind.value || null,
      year: Number.isFinite(yearVal) ? yearVal : null,
      publisher: el.infoPublisher.value.trim() || null,
      categories,
      author: el.infoAuthor.value.trim() || null,
      metadataSource: 'manual'
    });
    showToast('Detalhes atualizados.');
    closeAllSheets();
    await refreshLibrary();
  });

  el.btnFetchMeta.addEventListener('click', async () => {
    const queryTitle = el.infoName.value.trim();
    if (!queryTitle) return;
    el.btnFetchMeta.disabled = true;
    el.btnFetchMeta.textContent = 'Buscando…';
    try {
      const meta = await fetchComicMetadata(queryTitle);
      if (!meta) {
        showToast('Nenhum metadado encontrado para este título.');
        return;
      }
      if (meta.kind) el.infoKind.value = meta.kind;
      if (meta.year) el.infoYear.value = String(meta.year);
      if (meta.publisher) el.infoPublisher.value = meta.publisher;
      if (meta.categories?.length) el.infoCategories.value = meta.categories.join(', ');
      if (meta.author) el.infoAuthor.value = meta.author;
      el.infoMetaSource.textContent = `Encontrado em: ${meta.metadataSource}`;
      showToast('Metadados preenchidos! Toque em Salvar.');
    } catch {
      showToast('Erro ao consultar APIs de metadados.');
    } finally {
      el.btnFetchMeta.disabled = false;
      el.btnFetchMeta.textContent = 'Buscar via API';
    }
  });

  el.btnDeleteComic.addEventListener('click', async () => {
    const id = state.editingComicId;
    if (!id) return;
    if (state.deleteArmedId !== id) {
      state.deleteArmedId = id;
      el.btnDeleteComic.textContent = 'Confirmar remoção';
      return;
    }
    await LibraryRepository.deleteComic(id);
    closeAllSheets();
    await refreshLibrary();
    showToast('HQ removida da estante.');
  });
}

async function handleFiles(files) {
  const hasUnsupported = files.some((f) => UNSUPPORTED_COMIC_RE.test(f.name));
  const valid = files.filter((f) => SUPPORTED_EXTENSIONS_RE.test(f.name));
  if (valid.length === 0) {
    if (hasUnsupported) {
      showToast('Arquivos .cba (ACE) não são suportados. Converta para .cbz, .cbr ou .cb7.', 5000);
    } else {
      showToast('Nenhum arquivo suportado (.pdf, .cbz, .cbs, .cbr, .cb7, .cbt).');
    }
    return;
  }
  for (const file of valid) {
    await importFile(file);
  }
  await refreshLibrary();
}

async function importFile(file) {
  const estimate = await LibraryRepository.getEstimate();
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
    const format = created.format || getDisplayFormat(file.name, type);
    const coverBlob = await parser.getCoverBlob();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const cleanName = file.name.replace(/\.[^.]+$/, '');

    // Busca metadados em paralelo sem bloquear erro de importação se offline.
    const meta = await fetchComicMetadata(cleanName).catch(() => null);

    await LibraryRepository.saveComic({
      id,
      name: cleanName,
      type,
      format,
      source: LibraryRepository.getMode() === 'remote' ? 'remote' : 'local',
      fileBlob: file,
      coverBlob,
      fileSize: file.size,
      totalPages: parser.totalPages,
      lastPage: 0,
      kind: meta?.kind || null,
      publisher: meta?.publisher || null,
      categories: meta?.categories || [],
      author: meta?.author || null,
      year: meta?.year || null,
      metadataSource: meta?.metadataSource || null,
      addedAt: Date.now()
    });

    if (meta) {
      const label = [meta.kind, meta.publisher].filter(Boolean).join(' · ');
      showToast(`Adicionado${label ? ` (${label})` : ''}: ${cleanName}`);
    }
  } catch (err) {
    console.error(err);
    showToast(`Erro ao importar ${file.name}: ${err.message || 'formato inválido'}`, 5000);
  } finally {
    parser?.destroy();
  }
}

// ===================== LEITOR =====================
async function openComic(id) {
  const comic = await LibraryRepository.getComic(id);
  if (!comic) return;

  closeAllSheets();
  switchView('reader');
  state.currentComicId = id;
  el.readerTitle.textContent = comic.name;
  el.readerSubtitle.textContent = [comic.kind, comic.publisher].filter(Boolean).join(' · ');
  el.loadingIndicator.hidden = false;
  el.progressText.textContent = 'Carregando… 0%';

  try {
    const fileObj = await LibraryRepository.resolveComicFile(comic);
    const { parser, type } = await createParser(fileObj, (pct) => {
      el.progressText.textContent = `Carregando… ${Math.round(pct)}%`;
    });

    state.currentParserWrapper = { parser, type };

    if (!parser.totalPages || parser.totalPages < 1) {
      throw new Error('Arquivo não contém páginas legíveis.');
    }

    const doublePageDefault = await LibraryRepository.getPref('doublePage', isLandscapeDesktop());
    const readingDirection = await LibraryRepository.getPref('readingDirection', 'ltr');
    const flip3D = await LibraryRepository.getPref('pageFlip3D', true);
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

    let renderTimeoutId = null;
    try {
      await Promise.race([
        state.pageFlip.render({ animate: false }),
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
    LibraryRepository.updateProgress(state.currentComicId, currentPage);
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
    refreshLibrary();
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
  await LibraryRepository.setPref('readingDirection', normalized);
}

async function setFlip3D(enabled) {
  state.flip3D = !!enabled;
  applyFlip3DUI(state.flip3D);
  state.pageFlip?.setEnable3D(state.flip3D);
  await LibraryRepository.setPref('pageFlip3D', state.flip3D);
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
  await LibraryRepository.setPref('doublePage', isDouble);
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

function exitFocusMode() {
  state.focusMode = false;
  state.focusRegions = [];
  state.focusIndex = -1;
  el.spotlightOverlay.hidden = true;
  el.spotlightOverlay.style.clipPath = '';
  el.btnFocus.classList.remove('active');
}

// ---------- Zoom, Pan e Swipe (com preview 3D) ----------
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
  if (el.magnifier) el.magnifier.style.display = 'none';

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

  // Mouse / Trackpad: zoom com scroll/pinch e arraste quando com zoom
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

  // Clique/toque no centro: 1 toque alterna menu, 2 toques alterna zoom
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
    if (e.key === 'Escape' && !el.readerView.classList.contains('active')) {
      closeAllSheets();
      return;
    }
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
        if (state.focusMode) exitFocusMode();
        else if (state.zoom.scale > 1.01) resetZoom(true);
        else setBarsVisible(false);
        break;
    }
  });
}

// ===================== INIT =====================
function init() {
  setupShelfControls();
  setupReaderControls();
  setupKeyboardShortcuts();
  refreshStorageInfo();
  refreshLibrary();
}

init();
