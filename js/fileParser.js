// fileParser.js — Abstração de parsing para PDF, CBZ/CBS (zip) e CBR (rar).
// Cada parser expõe a mesma interface: { totalPages, getPage(index) -> {type,
// src|canvas}, getCoverBlob(), destroy() }. Isso permite que app.js e
// pageFlip.js trabalhem com qualquer formato de forma uniforme.

const PDFJS_VERSION = '3.11.174';
const JSZIP_VERSION = '3.10.1';
const LIBARCHIVE_VERSION = '2.0.2';

let pdfjsLoaded = null;
let jszipLoaded = null;
let libarchiveLoaded = null;
let libarchiveArchive = null;
let libarchiveWorkerBlobUrl = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded) return resolve();
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error(`Falha ao carregar script: ${src}`)));
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => {
      script.dataset.loaded = 'true';
      resolve();
    };
    script.onerror = () => reject(new Error(`Falha ao carregar script: ${src}`));
    document.head.appendChild(script);
  });
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Tempo esgotado carregando ${label}. Verifique sua conexão.`)), ms)
    )
  ]);
}

async function ensurePdfJs() {
  if (pdfjsLoaded) return pdfjsLoaded;
  pdfjsLoaded = withTimeout(
    loadScript(`https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.js`),
    15000,
    'PDF.js'
  ).then(async () => {
    const workerUrl = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.js`;

    // O PDF.js roda o parsing num Web Worker separado por padrão. Um Worker
    // criado com script de outra origem (CDN) é bloqueado ou se comporta de
    // forma inconsistente em vários navegadores/contextos (a promise de
    // getDocument() pode nunca resolver nem rejeitar, sem erro no console —
    // é um bug conhecido e reportado do próprio PDF.js). Para evitar essa
    // instabilidade sem precisar hospedar o worker no mesmo domínio,
    // buscamos o script do worker como texto e o envolvemos num Blob
    // same-origin: isso contorna a restrição cross-origin do construtor
    // Worker() mantendo o parsing fora da thread principal (sem travar a UI).
    try {
      const resp = await withTimeout(fetch(workerUrl), 15000, 'o worker do PDF.js');
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const workerCode = await resp.text();
      const blob = new Blob([workerCode], { type: 'application/javascript' });
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
    } catch (err) {
      // Fallback: desativa o worker dedicado e deixa o PDF.js processar na
      // própria thread principal ("fake worker"). Mais lento, porém
      // confiável — nunca fica preso esperando um worker que não chega.
      console.warn('Worker do PDF.js indisponível via Blob, usando fallback sem worker:', err);
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = '';
      window.pdfjsLib.disableWorker = true;
    }
  }).catch((err) => {
    pdfjsLoaded = null; // permite retry numa próxima tentativa
    throw err;
  });
  return pdfjsLoaded;
}

async function ensureJsZip() {
  if (jszipLoaded) return jszipLoaded;
  jszipLoaded = withTimeout(
    loadScript(`https://cdnjs.cloudflare.com/ajax/libs/jszip/${JSZIP_VERSION}/jszip.min.js`),
    15000,
    'JSZip'
  ).catch((err) => {
    jszipLoaded = null;
    throw err;
  });
  return jszipLoaded;
}

async function ensureLibarchive() {
  if (libarchiveLoaded) return libarchiveLoaded;
  const baseUrl = `https://cdn.jsdelivr.net/npm/libarchive.js@${LIBARCHIVE_VERSION}/dist`;
  const moduleUrl = `${baseUrl}/libarchive.js`;
  const workerUrl = `${baseUrl}/worker-bundle.js`;
  const wasmUrl = `${baseUrl}/libarchive.wasm`;

  libarchiveLoaded = withTimeout(
    (async () => {
      const [{ Archive }, workerResp] = await Promise.all([
        import(moduleUrl),
        fetch(workerUrl)
      ]);
      if (!Archive) {
        throw new Error('Módulo libarchive.js não exportou Archive.');
      }
      if (!workerResp.ok) {
        throw new Error(`HTTP ${workerResp.status} ao carregar o worker de .cbr.`);
      }
      const workerCode = await workerResp.text();
      // O worker roda via Blob URL (same-origin); apontar explicitamente o
      // libarchive.wasm para o CDN evita o erro de resolver "blob:libarchive.wasm".
      const patchedWorkerCode = workerCode.replace(
        'new URL("libarchive.wasm",import.meta.url).href',
        JSON.stringify(wasmUrl)
      );
      if (libarchiveWorkerBlobUrl) {
        URL.revokeObjectURL(libarchiveWorkerBlobUrl);
      }
      libarchiveWorkerBlobUrl = URL.createObjectURL(
        new Blob([patchedWorkerCode], { type: 'application/javascript' })
      );
      Archive.init({ workerUrl: libarchiveWorkerBlobUrl });
      libarchiveArchive = Archive;
    })(),
    25000,
    'o leitor de .cbr'
  ).catch((err) => {
    libarchiveLoaded = null;
    libarchiveArchive = null;
    throw err;
  });
  return libarchiveLoaded;
}

/** Ordenação natural: "page2.jpg" antes de "page10.jpg". */
export function naturalSort(a, b) {
  const re = /(\d+)|(\D+)/g;
  const aParts = String(a).match(re) || [];
  const bParts = String(b).match(re) || [];
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i] ?? '';
    const bp = bParts[i] ?? '';
    const an = parseInt(ap, 10);
    const bn = parseInt(bp, 10);
    if (!isNaN(an) && !isNaN(bn)) {
      if (an !== bn) return an - bn;
    } else if (ap !== bp) {
      return ap < bp ? -1 : 1;
    }
  }
  return 0;
}

const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|bmp)$/i;

// ===================== PDF =====================

class PdfParser {
  constructor(pdfDoc) {
    this.pdfDoc = pdfDoc;
    this.totalPages = pdfDoc.numPages;
    this._pageCache = new Map();
  }

  static async create(arrayBuffer) {
    await ensurePdfJs();
    const useWorker = !!window.pdfjsLib.GlobalWorkerOptions.workerSrc;
    const pdfDoc = await withTimeout(
      window.pdfjsLib.getDocument({ data: arrayBuffer, disableWorker: !useWorker }).promise,
      30000,
      'o PDF'
    );
    return new PdfParser(pdfDoc);
  }

  /**
   * Renderiza a página em um canvas com DPR para nitidez, limitando a
   * resolução final para não estourar memória em dispositivos móveis
   * (um canvas de dezenas de megapixels pode travar o render no WebView).
   */
  async getPage(index, maxDpr = 2) {
    const pageNum = index + 1;
    const page = await this.pdfDoc.getPage(pageNum);
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    const baseViewport = page.getViewport({ scale: 1.5 * dpr });

    const MAX_DIMENSION = 2400; // px, por lado
    const largestSide = Math.max(baseViewport.width, baseViewport.height);
    const extraScale = largestSide > MAX_DIMENSION ? MAX_DIMENSION / largestSide : 1;
    const viewport = extraScale < 1
      ? page.getViewport({ scale: 1.5 * dpr * extraScale })
      : baseViewport;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
    page.cleanup();
    return { type: 'canvas', canvas };
  }

  async getCoverBlob() {
    const { canvas } = await this.getPage(0, 1);
    return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.75));
  }

  destroy() {
    this.pdfDoc.destroy();
    this._pageCache.clear();
  }
}

// ===================== CBZ / CBS (ZIP) =====================

class ZipParser {
  constructor(zip, imageEntries) {
    this.zip = zip;
    this.imageEntries = imageEntries;
    this.totalPages = imageEntries.length;
    this._urlCache = new Map();
  }

  static async create(arrayBuffer) {
    await ensureJsZip();
    const zip = await window.JSZip.loadAsync(arrayBuffer);
    const entries = [];
    zip.forEach((relPath, entry) => {
      if (!entry.dir && IMAGE_EXT_RE.test(relPath)) entries.push(relPath);
    });
    entries.sort(naturalSort);
    if (entries.length === 0) {
      throw new Error('Nenhuma imagem encontrada no arquivo.');
    }
    return new ZipParser(zip, entries);
  }

  async getPage(index) {
    if (this._urlCache.has(index)) {
      return { type: 'image', src: this._urlCache.get(index) };
    }
    const entry = this.zip.file(this.imageEntries[index]);
    const blob = await entry.async('blob');
    const url = URL.createObjectURL(blob);
    this._urlCache.set(index, url);
    return { type: 'image', src: url };
  }

  async getCoverBlob() {
    const entry = this.zip.file(this.imageEntries[0]);
    return entry.async('blob');
  }

  destroy() {
    for (const url of this._urlCache.values()) URL.revokeObjectURL(url);
    this._urlCache.clear();
  }
}

// ===================== CBR (RAR, via libarchive.js WASM) =====================

function mimeTypeForImage(name) {
  const lower = String(name).toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'application/octet-stream';
}

class RarParser {
  constructor(archive, imageEntries) {
    this.archive = archive;
    this.imageEntries = imageEntries; // [{ path, name, fileObj }]
    this.totalPages = imageEntries.length;
    this._urlCache = new Map();
    this._blobCache = new Map();
  }

  static async create(arrayBuffer, fileName = 'archive.cbr') {
    await ensureLibarchive();
    const archive = await withTimeout(
      libarchiveArchive.open(new File([arrayBuffer], fileName)),
      30000,
      'o arquivo .cbr'
    );
    try {
      const filesObj = await withTimeout(
        archive.getFilesArray(),
        30000,
        'o índice do arquivo .cbr'
      );
      const entries = filesObj
        .map((f) => ({
          path: `${f.path || ''}${f.file.name}`,
          name: f.file.name,
          fileObj: f.file
        }))
        .filter((f) => IMAGE_EXT_RE.test(f.name));
      entries.sort((a, b) => naturalSort(a.path, b.path));
      if (entries.length === 0) {
        throw new Error('Nenhuma imagem encontrada no arquivo .cbr.');
      }
      return new RarParser(archive, entries);
    } catch (err) {
      archive.close?.();
      throw err;
    }
  }

  async _extractBlob(index) {
    if (this._blobCache.has(index)) {
      return this._blobCache.get(index);
    }
    const entry = this.imageEntries[index];
    const file = await entry.fileObj.extract();
    if (!file) {
      throw new Error(`Não foi possível extrair a página ${index + 1} do arquivo .cbr.`);
    }
    const mime = mimeTypeForImage(entry.name);
    const blob = file instanceof Blob
      ? (file.type === mime ? file : new Blob([file], { type: mime }))
      : new Blob([file], { type: mime });
    // Guarda apenas a capa no cache de blob para evitar duplicar páginas em memória.
    if (index === 0) this._blobCache.set(0, blob);
    return blob;
  }

  async getPage(index) {
    if (this._urlCache.has(index)) {
      return { type: 'image', src: this._urlCache.get(index) };
    }
    const blob = await this._extractBlob(index);
    const url = URL.createObjectURL(blob);
    this._urlCache.set(index, url);
    return { type: 'image', src: url };
  }

  async getCoverBlob() {
    return this._extractBlob(0);
  }

  destroy() {
    for (const url of this._urlCache.values()) URL.revokeObjectURL(url);
    this._urlCache.clear();
    this._blobCache.clear();
    this.archive?.close?.();
    this.archive = null;
  }
}

// ===================== Detecção de tipo + fachada pública =====================

function detectType(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) return 'pdf';
  if (name.endsWith('.cbz') || name.endsWith('.cbs') || name.endsWith('.zip')) return 'zip';
  if (name.endsWith('.cbr') || name.endsWith('.rar')) return 'rar';
  return null;
}

/** Checa magic bytes para distinguir zip disfarçado de rar disfarçado. */
async function sniffType(file) {
  const buf = await file.slice(0, 8).arrayBuffer();
  const bytes = new Uint8Array(buf);
  // ZIP: 50 4B 03 04 (ou 05/06, 07/08)
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return 'zip';
  // RAR: 52 61 72 21 1A 07 (v4: 00, v5: 01)
  if (bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21) return 'rar';
  // PDF: 25 50 44 46
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'pdf';
  return null;
}

/**
 * Cria o parser correto para um File/Blob, reportando progresso de
 * carregamento via onProgress(percent).
 */
export async function createParser(file, onProgress = () => {}) {
  let type = detectType(file);
  const sniffed = await sniffType(file).catch(() => null);
  if (sniffed && sniffed !== type) {
    // Extensão não bate com o conteúdo real (ex.: .cbr que é na verdade um zip).
    type = sniffed;
  }
  if (!type) {
    throw new Error('Formato de arquivo não suportado.');
  }

  onProgress(10);
  const arrayBuffer = await readFileWithProgress(file, (p) => onProgress(10 + p * 0.6));
  onProgress(70);

  let parser;
  if (type === 'pdf') {
    parser = await PdfParser.create(arrayBuffer);
  } else if (type === 'zip') {
    parser = await ZipParser.create(arrayBuffer);
  } else if (type === 'rar') {
    parser = await RarParser.create(arrayBuffer, file.name || 'archive.cbr');
  } else {
    throw new Error('Formato de arquivo não suportado.');
  }

  onProgress(100);
  return { parser, type };
}

function readFileWithProgress(file, onProgress) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}
