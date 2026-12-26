// libraryRepository.js — Camada de repositório da biblioteca de HQs.
// Desacopla o restante do app da origem real dos arquivos: hoje usa IndexedDB
// local (LocalIndexedDbProvider), mas já define o contrato e o adapter pronto
// para conectar um banco de dados / storage remoto no futuro (Supabase,
// Firebase, R2/S3, API REST própria), eliminando a necessidade de upload manual.
//
// Schema unificado de uma HQ (ComicRecord):
// {
//   id: string,
//   name: string,
//   type: 'pdf' | 'zip' | 'archive' | 'rar',
//   format: 'PDF' | 'CBZ' | 'CBR' | 'CBS' | 'CB7' | 'CBT' | 'ZIP' | 'RAR' | '7Z' | 'TAR',
//   source: 'local' | 'remote',
//   fileBlob: Blob | File | null,   // presente em HQs locais ou cacheadas offline
//   remoteUrl: string | null,       // URL remota/assinada (banco futuro)
//   coverBlob: Blob | null,         // thumbnail em cache local
//   coverUrl: string | null,        // URL remota da capa (banco futuro)
//   fileSize: number | null,
//   totalPages: number,
//   lastPage: number,
//   kind: 'HQ' | 'Mangá' | 'Manhwa' | 'Manhua' | null,
//   publisher: string | null,       // editora (ex.: DC Comics, Marvel, Panini, Shueisha)
//   categories: string[],           // gêneros/temas normalizados
//   author: string | null,
//   year: number | null,
//   metadataSource: 'jikan' | 'openlibrary' | 'anilist' | 'manual' | null,
//   addedAt: number,
//   updatedAt: number,
//   checksum: string | null
// }

import { Storage, getStorageEstimate } from './storage.js?v=9';

function inferFormat(record) {
  if (record.format) return String(record.format).toUpperCase();
  if (record.fileBlob?.name) {
    const ext = record.fileBlob.name.split('.').pop();
    if (ext && ext.length <= 4) return ext.toUpperCase();
  }
  if (record.type === 'pdf') return 'PDF';
  if (record.type === 'zip') return 'CBZ';
  if (record.type === 'rar' || record.type === 'archive') return 'CBR';
  return 'HQ';
}

export function normalizeComicRecord(raw = {}) {
  const now = Date.now();
  const categories = Array.isArray(raw.categories)
    ? [...new Set(raw.categories.map((c) => String(c || '').trim()).filter(Boolean))]
    : [];
  return {
    id: raw.id,
    name: raw.name || 'Sem título',
    type: raw.type || 'pdf',
    format: inferFormat(raw),
    source: raw.source || (raw.remoteUrl ? 'remote' : 'local'),
    fileBlob: raw.fileBlob || null,
    remoteUrl: raw.remoteUrl || null,
    coverBlob: raw.coverBlob || null,
    coverUrl: raw.coverUrl || null,
    fileSize: raw.fileSize ?? raw.fileBlob?.size ?? null,
    totalPages: raw.totalPages || 0,
    lastPage: raw.lastPage || 0,
    kind: raw.kind || null,
    publisher: raw.publisher ? String(raw.publisher).trim() : null,
    categories,
    author: raw.author ? String(raw.author).trim() : null,
    year: Number.isFinite(Number(raw.year)) && Number(raw.year) > 0 ? Number(raw.year) : null,
    metadataSource: raw.metadataSource || null,
    metadataCheckedAt: raw.metadataCheckedAt || null,
    addedAt: raw.addedAt || now,
    updatedAt: raw.updatedAt || raw.addedAt || now,
    checksum: raw.checksum || null
  };
}

/** Provider ativo atual: IndexedDB local no navegador. */
export class LocalIndexedDbProvider {
  constructor() {
    this.mode = 'local';
    this.label = 'Armazenamento local';
  }

  async listComics() {
    const items = await Storage.getAllComics();
    return items.map(normalizeComicRecord);
  }

  async getComic(id) {
    const item = await Storage.getComic(id);
    return item ? normalizeComicRecord(item) : null;
  }

  async resolveComicFile(comic) {
    if (comic?.fileBlob) return comic.fileBlob;
    if (comic?.remoteUrl) {
      const resp = await fetch(comic.remoteUrl);
      if (!resp.ok) throw new Error(`Falha ao baixar arquivo (HTTP ${resp.status}).`);
      const blob = await resp.blob();
      return new File([blob], `${comic.name}.${(comic.format || 'cbz').toLowerCase()}`, {
        type: blob.type || 'application/octet-stream'
      });
    }
    throw new Error('Arquivo da HQ não encontrado.');
  }

  async saveComic(record) {
    const normalized = normalizeComicRecord({ ...record, updatedAt: Date.now() });
    await Storage.saveComic(normalized);
    return normalized;
  }

  async deleteComic(id) {
    return Storage.deleteComic(id);
  }

  async updateProgress(id, lastPage) {
    return Storage.updateLastPage(id, lastPage);
  }

  async updateMetadata(id, patch = {}) {
    const existing = await Storage.getComic(id);
    if (!existing) return null;
    const updated = normalizeComicRecord({
      ...existing,
      ...patch,
      id: existing.id,
      fileBlob: existing.fileBlob,
      updatedAt: Date.now()
    });
    await Storage.saveComic(updated);
    return updated;
  }

  async getPref(key, fallback = null) {
    return Storage.getPref(key, fallback);
  }

  async setPref(key, value) {
    return Storage.setPref(key, value);
  }

  async getEstimate() {
    return getStorageEstimate();
  }
}

/**
 * Adapter stub para conectar um banco de dados / backend futuro (ex.: REST API,
 * Supabase, Cloudflare R2/D1, Firebase).
 *
 * Exemplo de ativação futura:
 *   LibraryRepository.setProvider(new RemoteLibraryProvider({
 *     baseUrl: 'https://api.seusite.com',
 *     getHeaders: () => ({ Authorization: `Bearer ${token}` })
 *   }));
 */
export class RemoteLibraryProvider {
  constructor({ baseUrl = '', getHeaders = () => ({}) } = {}) {
    this.mode = 'remote';
    this.label = 'Banco de dados';
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.getHeaders = getHeaders;
  }

  _assertConfigured() {
    if (!this.baseUrl) {
      throw new Error('Banco de dados remoto ainda não configurado.');
    }
  }

  async _request(path, options = {}) {
    this._assertConfigured();
    const resp = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers: {
        ...this.getHeaders(),
        ...(options.headers || {})
      }
    });
    if (!resp.ok) {
      throw new Error(`Erro no banco remoto (HTTP ${resp.status}).`);
    }
    return resp;
  }

  async listComics() {
    const data = await (await this._request('/comics')).json();
    return Array.isArray(data) ? data.map(normalizeComicRecord) : [];
  }

  async getComic(id) {
    const data = await (await this._request(`/comics/${encodeURIComponent(id)}`)).json();
    return data ? normalizeComicRecord(data) : null;
  }

  async resolveComicFile(comic) {
    const url = comic?.remoteUrl || `${this.baseUrl}/comics/${encodeURIComponent(comic.id)}/file`;
    const resp = await fetch(url, { headers: this.getHeaders() });
    if (!resp.ok) throw new Error(`Falha ao baixar HQ remota (HTTP ${resp.status}).`);
    const blob = await resp.blob();
    const ext = (comic?.format || 'cbz').toLowerCase();
    return new File([blob], `${comic?.name || 'hq'}.${ext}`, {
      type: blob.type || 'application/octet-stream'
    });
  }

  async saveComic(record) {
    const form = new FormData();
    form.append('name', record.name || 'Sem título');
    form.append('format', record.format || 'CBZ');
    form.append('totalPages', String(record.totalPages || 0));
    if (record.fileBlob) form.append('file', record.fileBlob);
    if (record.coverBlob) form.append('cover', record.coverBlob);
    const saved = await (await this._request('/comics', { method: 'POST', body: form })).json();
    return normalizeComicRecord(saved);
  }

  async deleteComic(id) {
    await this._request(`/comics/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async updateProgress(id, lastPage) {
    await this._request(`/comics/${encodeURIComponent(id)}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastPage, updatedAt: Date.now() })
    });
  }

  async updateMetadata(id, patch = {}) {
    const data = await (await this._request(`/comics/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...patch, updatedAt: Date.now() })
    })).json();
    return normalizeComicRecord(data);
  }

  async getPref(key, fallback = null) {
    // Preferências de leitura continuam locais para resposta instantânea.
    return Storage.getPref(key, fallback);
  }

  async setPref(key, value) {
    return Storage.setPref(key, value);
  }

  async getEstimate() {
    return null;
  }
}

let activeProvider = new LocalIndexedDbProvider();

export const LibraryRepository = {
  setProvider(provider) {
    activeProvider = provider;
  },
  getProvider() {
    return activeProvider;
  },
  getMode() {
    return activeProvider.mode;
  },
  getLabel() {
    return activeProvider.label;
  },
  listComics: () => activeProvider.listComics(),
  getComic: (id) => activeProvider.getComic(id),
  resolveComicFile: (comic) => activeProvider.resolveComicFile(comic),
  saveComic: (comic) => activeProvider.saveComic(comic),
  deleteComic: (id) => activeProvider.deleteComic(id),
  updateProgress: (id, lastPage) => activeProvider.updateProgress(id, lastPage),
  updateMetadata: (id, patch) => activeProvider.updateMetadata(id, patch),
  getPref: (key, fallback = null) => activeProvider.getPref(key, fallback),
  setPref: (key, value) => activeProvider.setPref(key, value),
  getEstimate: () => activeProvider.getEstimate()
};
