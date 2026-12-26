// pageFlip.js — Controle de exibição e transição de páginas.
// Suporta animação 3D de virar página (configurável), modo página única e
// dupla, e sentido de leitura ocidental (LTR) ou oriental/mangá (RTL).

const FLIP_DURATION_MS = 460;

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
    this.render();
  }

  setEnable3D(enabled) {
    this.enable3D = !!enabled;
    if (!this.enable3D) this._clearFlipOverlay();
  }

  setReadingDirection(dir) {
    this.readingDirection = dir === 'rtl' ? 'rtl' : 'ltr';
    this.container.classList.toggle('flip-container--rtl', this.readingDirection === 'rtl');
    this._clearFlipOverlay();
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

  _playFlip3D(outgoingNodes, incomingNodes, { goingForward, isDouble, isRtl }) {
    this._clearFlipOverlay();
    if (!outgoingNodes.length || !incomingNodes.length) return;

    const stage = document.createElement('div');
    stage.className = 'flip-stage-3d';

    // Em leitura ocidental (LTR), avançar vira a página atual para a esquerda
    // (lombada à esquerda) e voltar traz a página anterior da esquerda para a direita.
    // Em leitura oriental/mangá (RTL), o sentido espelha na lombada direita.
    const hingeLeft = !isRtl;

    if (goingForward) {
      // Nova página fica por baixo sendo revelada; página antiga vira por cima.
      const under = this._buildFace(incomingNodes, isDouble, isRtl, 'flip-under flip-under--reveal');
      stage.appendChild(under);

      const sheet = document.createElement('div');
      sheet.className = `flip-sheet ${hingeLeft ? 'flip-sheet--origin-left flip-sheet--out-left' : 'flip-sheet--origin-right flip-sheet--out-right'}`;
      sheet.appendChild(this._buildFace(outgoingNodes, isDouble, isRtl, 'flip-sheet-face'));
      const shade = document.createElement('div');
      shade.className = 'flip-sheet-shade';
      sheet.appendChild(shade);
      const back = document.createElement('div');
      back.className = 'flip-sheet-back';
      sheet.appendChild(back);
      stage.appendChild(sheet);
    } else {
      // Página atual fica por baixo escurecendo; página anterior desce por cima.
      const under = this._buildFace(outgoingNodes, isDouble, isRtl, 'flip-under flip-under--cover');
      stage.appendChild(under);

      const sheet = document.createElement('div');
      sheet.className = `flip-sheet ${hingeLeft ? 'flip-sheet--origin-left flip-sheet--in-from-left' : 'flip-sheet--origin-right flip-sheet--in-from-right'}`;
      sheet.appendChild(this._buildFace(incomingNodes, isDouble, isRtl, 'flip-sheet-face'));
      const shade = document.createElement('div');
      shade.className = 'flip-sheet-shade';
      sheet.appendChild(shade);
      const back = document.createElement('div');
      back.className = 'flip-sheet-back';
      sheet.appendChild(back);
      stage.appendChild(sheet);
    }

    this.container.appendChild(stage);
    this._activeFlip = stage;
    this._flipTimer = setTimeout(() => {
      this._clearFlipOverlay();
    }, FLIP_DURATION_MS + 40);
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
      node.alt = `Página ${index + 1}`;
    }
    node.dataset.pageIndex = String(index);
    this._renderCache.set(index, node);
    this._pruneCache(index);
    return node;
  }

  /** Mantém só a página atual +/-1 de distância em memória (lazy rendering). */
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
    // Captura o snapshot antes do await para que _pruneCache() não zere canvas de saída.
    const outgoingSnapshots = animate
      ? Array.from(this.container.querySelectorAll('[data-page-index]')).map((n) => this._cloneNodeForFlip(n))
      : [];

    const indices = [];
    if (isDouble) {
      // Alinha para que o spread contenha (0,1), (2,3)...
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
        isRtl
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
    if (clamped === this.currentPage) return;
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
    for (const node of this._renderCache.values()) {
      if (node.tagName === 'IMG' && node.src.startsWith('blob:')) {
        // URLs de blob são revogadas centralmente pelo parser (fileParser.js).
      }
    }
    this._renderCache.clear();
    this.container.innerHTML = '';
  }
}
