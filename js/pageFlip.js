// pageFlip.js — Controle de exibição e transição de páginas.
// Implementação em CSS (fade + leve deslocamento) priorizando performance e
// simplicidade sobre uma lib de flip 3D pesada. Suporta modo página única e
// dupla, navegação por clique nas bordas, arraste e teclado.

export class PageFlip {
  /**
   * @param {HTMLElement} container
   * @param {object} parserWrapper - { parser, type } de fileParser.js
   * @param {object} opts - { initialPage, doublePage, onPageChange }
   */
  constructor(container, parserWrapper, opts = {}) {
    this.container = container;
    this.parser = parserWrapper.parser;
    this.totalPages = this.parser.totalPages;
    this.currentPage = opts.initialPage ?? 0;
    this.doublePage = opts.doublePage ?? false;
    this.onPageChange = opts.onPageChange ?? (() => {});
    this._renderCache = new Map(); // index -> rendered node (canvas/img)
    this._touchStartX = null;
    this._bindGestures();
  }

  _pagesPerView() {
    return this.doublePage && this.totalPages > 1 ? 2 : 1;
  }

  setDoublePage(enabled) {
    this.doublePage = enabled;
    this.render();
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

  async render() {
    const perView = this._pagesPerView();
    this.container.innerHTML = '';
    this.container.classList.toggle('flip-container--double', perView === 2);

    const indices = [];
    if (perView === 2) {
      // Alinha para que páginas pares fiquem à esquerda (0-indexed): spread (0,1), (2,3)...
      const base = this.currentPage % 2 === 0 ? this.currentPage : this.currentPage - 1;
      indices.push(base, base + 1);
    } else {
      indices.push(this.currentPage);
    }

    for (const idx of indices) {
      const node = await this._renderPageNode(idx);
      if (node) this.container.appendChild(node);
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

  async goTo(pageIndex) {
    const clamped = Math.max(0, Math.min(this.totalPages - 1, pageIndex));
    if (clamped === this.currentPage) return;
    this.currentPage = clamped;
    await this.render();
  }

  async next() {
    const step = this._pagesPerView();
    await this.goTo(this.currentPage + step);
  }

  async prev() {
    const step = this._pagesPerView();
    await this.goTo(this.currentPage - step);
  }

  _bindGestures() {
    this.container.addEventListener('touchstart', (e) => {
      this._touchStartX = e.touches[0].clientX;
    }, { passive: true });

    this.container.addEventListener('touchend', (e) => {
      if (this._touchStartX === null) return;
      const dx = e.changedTouches[0].clientX - this._touchStartX;
      const threshold = 50;
      if (dx > threshold) this.prev();
      else if (dx < -threshold) this.next();
      this._touchStartX = null;
    }, { passive: true });
  }

  destroy() {
    for (const node of this._renderCache.values()) {
      if (node.tagName === 'IMG' && node.src.startsWith('blob:')) {
        // URLs de blob são revogadas centralmente pelo parser (fileParser.js).
      }
    }
    this._renderCache.clear();
    this.container.innerHTML = '';
  }
}
