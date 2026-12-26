// pageFlip.js — Controle de exibição e transição de páginas.
// Suporta animação 3D realista de virar página (lombada, sombra projetada,
// brilho de papel e inclinação interativa durante o swipe), modo página única
// e dupla, e sentido de leitura ocidental (LTR) ou oriental/mangá (RTL).

const FLIP_DURATION_MS = 520;

export class PageFlip {
  /**
   * @param {HTMLElement} container
   * @param {object} parserWrapper - { parser, type } de fileParser.js
   * @param {object} opts - { initialPage, doublePage, enable3D, readingDirection, onPageChange }
   */
  constructor(container, parserWrapper, opts = {}) {
    this.container = container;
    this.parser = parserWrapper.parser;
    this.totalPages = this.parser.totalPages;
    this.currentPage = opts.initialPage ?? 0;
    this.doublePage = opts.doublePage ?? false;
    this.enable3D = opts.enable3D ?? true;
    this.readingDirection = opts.readingDirection === 'rtl' ? 'rtl' : 'ltr';
    this.onPageChange = opts.onPageChange ?? (() => {});
    this._renderCache = new Map(); // index -> rendered node (canvas/img)
    this._activeFlip = null;
    this._flipTimer = null;
    this._renderToken = 0;
  }

  _pagesPerView() {
    return this.doublePage && this.totalPages > 1 ? 2 : 1;
  }

  setDoublePage(enabled) {
    this.doublePage = enabled;
    this.render({ animate: false });
  }

  setEnable3D(enabled) {
    this.enable3D = !!enabled;
    if (!this.enable3D) {
      this._clearFlipOverlay();
      this.clearDragPreview(false);
    }
  }

  setReadingDirection(dir) {
    this.readingDirection = dir === 'rtl' ? 'rtl' : 'ltr';
    this.container.classList.toggle('flip-container--rtl', this.readingDirection === 'rtl');
    this._clearFlipOverlay();
  }

  /** Inclinação 3D interativa enquanto o usuário arrasta com 1 dedo. */
  setDragPreview(dx, stageWidth) {
    if (!this.enable3D || this._activeFlip) return;
    const width = Math.max(240, stageWidth || window.innerWidth || 360);
    const ratio = Math.max(-1, Math.min(1, dx / width));
    const rotateY = ratio * 22; // graus
    const translateX = ratio * 38; // px
    const scale = 1 - Math.abs(ratio) * 0.04;
    this.container.style.transition = 'none';
    this.container.style.transform = `perspective(1600px) translate3d(${translateX}px, 0, 0) rotateY(${rotateY}deg) scale(${scale})`;
  }

  clearDragPreview(animate = true) {
    this.container.style.transition = animate ? 'transform 220ms cubic-bezier(0.22, 0.61, 0.36, 1)' : 'none';
    this.container.style.transform = '';
  }

  _clearFlipOverlay() {
    clearTimeout(this._flipTimer);
    this._flipTimer = null;
    if (this._activeFlip) {
      this._activeFlip.remove();
      this._activeFlip = null;
    }
  }

  _cloneNodeForFlip(node) {
    if (node.tagName === 'CANVAS') {
      const copy = document.createElement('canvas');
      copy.width = node.width;
      copy.height = node.height;
      const ctx = copy.getContext('2d');
      if (ctx && node.width > 0 && node.height > 0) {
        ctx.drawImage(node, 0, 0);
      }
      return copy;
    }
    const copy = node.cloneNode(true);
    copy.removeAttribute('data-page-index');
    return copy;
  }

  _measureLeafRect(nodes, isDouble) {
    const cRect = this.container.getBoundingClientRect();
    if (!nodes.length || !cRect.width || !cRect.height) return null;

    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    for (const node of nodes) {
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      left = Math.min(left, r.left - cRect.left);
      right = Math.max(right, r.right - cRect.left);
      top = Math.min(top, r.top - cRect.top);
      bottom = Math.max(bottom, r.bottom - cRect.top);
    }
    if (!isFinite(left) || right - left < 10) return null;

    // Padding leve garante que a sombra/lombada acompanhe a proporção real da página.
    return {
      left: Math.max(0, left),
      top: Math.max(0, top),
      width: Math.min(cRect.width, right - left),
      height: Math.min(cRect.height, bottom - top),
      isDouble
    };
  }

  _buildFace(nodes, isDouble, isRtl, className = 'flip-sheet-face') {
    const face = document.createElement('div');
    face.className = className;
    if (isDouble) face.classList.add('flip-sheet-face--double');
    if (isRtl) face.classList.add('flip-sheet-face--rtl');
    for (const node of nodes) {
      face.appendChild(this._cloneNodeForFlip(node));
    }
    return face;
  }

  _playFlip3D(outgoingSnapshots, incomingNodes, { goingForward, isDouble, isRtl, leafRect }) {
    this._clearFlipOverlay();
    if (!outgoingSnapshots.length || !incomingNodes.length) return;

    const stage = document.createElement('div');
    stage.className = 'flip-stage-3d';

    const book = document.createElement('div');
    book.className = `flip-book ${isRtl ? 'flip-book--rtl' : 'flip-book--ltr'}`;
    if (leafRect) {
      book.style.left = `${leafRect.left}px`;
      book.style.top = `${leafRect.top}px`;
      book.style.width = `${leafRect.width}px`;
      book.style.height = `${leafRect.height}px`;
    } else {
      book.classList.add('flip-book--full');
    }

    // Em leitura ocidental (LTR), avançar vira a página atual para a esquerda
    // (lombada à esquerda) e voltar traz a página anterior da esquerda para a direita.
    // Em leitura oriental/mangá (RTL), o sentido espelha na lombada direita.
    const hingeLeft = !isRtl;

    const createSheet = (frontNodes, animClass) => {
      const sheet = document.createElement('div');
      sheet.className = `flip-sheet ${hingeLeft ? 'flip-sheet--origin-left' : 'flip-sheet--origin-right'} ${animClass}`;
      sheet.appendChild(this._buildFace(frontNodes, isDouble, isRtl, 'flip-sheet-face'));

      const sheen = document.createElement('div');
      sheen.className = 'flip-sheet-sheen';
      sheet.appendChild(sheen);

      const shade = document.createElement('div');
      shade.className = 'flip-sheet-shade';
      sheet.appendChild(shade);

      const back = document.createElement('div');
      back.className = 'flip-sheet-back';
      sheet.appendChild(back);

      return sheet;
    };

    const castShadow = document.createElement('div');
    castShadow.className = `flip-cast-shadow ${hingeLeft ? 'flip-cast-shadow--left' : 'flip-cast-shadow--right'}`;

    if (goingForward) {
      const under = this._buildFace(incomingNodes, isDouble, isRtl, 'flip-under flip-under--reveal');
      book.appendChild(under);
      book.appendChild(castShadow);
      book.appendChild(
        createSheet(outgoingSnapshots, hingeLeft ? 'flip-sheet--out-left' : 'flip-sheet--out-right')
      );
    } else {
      const under = this._buildFace(outgoingSnapshots, isDouble, isRtl, 'flip-under flip-under--cover');
      book.appendChild(under);
      book.appendChild(castShadow);
      book.appendChild(
        createSheet(incomingNodes, hingeLeft ? 'flip-sheet--in-from-left' : 'flip-sheet--in-from-right')
      );
    }

    stage.appendChild(book);
    this.container.appendChild(stage);
    this._activeFlip = stage;
    this._flipTimer = setTimeout(() => {
      this._clearFlipOverlay();
    }, FLIP_DURATION_MS + 45);
  }

  async _renderPageNode(index) {
    if (index < 0 || index >= this.totalPages) return null;
    if (this._renderCache.has(index)) return this._renderCache.get(index);

    const page = await this.parser.getPage(index);
    let node;
    if (page.type === 'canvas') {
      node = page.canvas;
    } else {
      node = document.createElement('img');
      node.src = page.src;
      node.loading = 'eager';
      node.decoding = 'async';
      node.alt = `Página ${index + 1}`;
      // Pré-decodifica a imagem para evitar flash branco no 1º frame do flip 3D.
      if (typeof node.decode === 'function') {
        await node.decode().catch(() => {});
      }
    }
    node.dataset.pageIndex = String(index);
    this._renderCache.set(index, node);
    this._pruneCache(index);
    return node;
  }

  /** Mantém só a página atual +/-2 de distância em memória (lazy rendering). */
  _pruneCache(centerIndex) {
    for (const [idx, node] of this._renderCache.entries()) {
      if (Math.abs(idx - centerIndex) > 2) {
        if (node.tagName === 'CANVAS') {
          node.width = 0;
          node.height = 0;
        }
        this._renderCache.delete(idx);
      }
    }
  }

  async render(opts = {}) {
    const token = ++this._renderToken;
    const perView = this._pagesPerView();
    const isDouble = perView === 2;
    const isRtl = this.readingDirection === 'rtl';
    const animate = !!opts.animate && this.enable3D;

    // Remove inclinação de swipe antes de medir e iniciar o flip 3D completo.
    this.clearDragPreview(false);

    const currentNodes = animate
      ? Array.from(this.container.querySelectorAll('[data-page-index]'))
      : [];
    // Captura medidas e snapshot antes do await para que _pruneCache() não zere canvas de saída.
    const leafRect = animate ? this._measureLeafRect(currentNodes, isDouble) : null;
    const outgoingSnapshots = animate
      ? currentNodes.map((n) => this._cloneNodeForFlip(n))
      : [];

    const indices = [];
    if (isDouble) {
      const base = this.currentPage % 2 === 0 ? this.currentPage : this.currentPage - 1;
      indices.push(base, base + 1);
    } else {
      indices.push(this.currentPage);
    }

    const nodes = [];
    for (const idx of indices) {
      const node = await this._renderPageNode(idx);
      if (token !== this._renderToken) return;
      if (node) nodes.push(node);
    }

    this._clearFlipOverlay();
    this.container.innerHTML = '';
    this.container.classList.toggle('flip-container--double', isDouble);
    this.container.classList.toggle('flip-container--rtl', isRtl);

    for (const node of nodes) {
      this.container.appendChild(node);
    }

    if (animate && outgoingSnapshots.length > 0 && nodes.length > 0) {
      this._playFlip3D(outgoingSnapshots, nodes, {
        goingForward: opts.goingForward ?? true,
        isDouble,
        isRtl,
        leafRect
      });
    }

    this.onPageChange(this.currentPage, this.totalPages);
    this._preloadNeighbors();
  }

  _preloadNeighbors() {
    const perView = this._pagesPerView();
    const next = this.currentPage + perView;
    const prev = this.currentPage - 1;
    this._renderPageNode(next).catch(() => {});
    this._renderPageNode(prev).catch(() => {});
  }

  async goTo(pageIndex, opts = {}) {
    const clamped = Math.max(0, Math.min(this.totalPages - 1, pageIndex));
    if (clamped === this.currentPage) {
      this.clearDragPreview(true);
      return;
    }
    const goingForward = clamped > this.currentPage;
    const animate = opts.animate !== false;
    this.currentPage = clamped;
    await this.render({ animate, goingForward });
  }

  async next() {
    const step = this._pagesPerView();
    await this.goTo(this.currentPage + step, { animate: true });
  }

  async prev() {
    const step = this._pagesPerView();
    await this.goTo(this.currentPage - step, { animate: true });
  }

  destroy() {
    this._renderToken++;
    this._clearFlipOverlay();
    this.clearDragPreview(false);
    for (const node of this._renderCache.values()) {
      if (node.tagName === 'IMG' && node.src.startsWith('blob:')) {
        // URLs de blob são revogadas centralmente pelo parser (fileParser.js).
      }
    }
    this._renderCache.clear();
    this.container.innerHTML = '';
  }
}
