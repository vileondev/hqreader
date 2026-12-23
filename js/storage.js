// storage.js — Persistência local via IndexedDB (nativo, sem dependências).
// Guarda: metadados da HQ (nome, tipo), arquivo bruto (Blob), capa (thumbnail),
// última página lida e preferências do usuário.

const DB_NAME = 'hq-reader-db';
const DB_VERSION = 1;
const STORE_COMICS = 'comics';
const STORE_PREFS = 'prefs';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_COMICS)) {
        const store = db.createObjectStore(STORE_COMICS, { keyPath: 'id' });
        store.createIndex('addedAt', 'addedAt');
      }
      if (!db.objectStoreNames.contains(STORE_PREFS)) {
        db.createObjectStore(STORE_PREFS, { keyPath: 'key' });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeName, mode) {
  return openDB().then((db) => db.transaction(storeName, mode).objectStore(storeName));
}

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Traduz erros de quota do IndexedDB numa mensagem acionável para o usuário. */
function friendlyStorageError(err) {
  const name = err && (err.name || '');
  if (name === 'QuotaExceededError' || /quota/i.test(err?.message || '')) {
    return new Error(
      'Espaço de armazenamento do navegador insuficiente para este arquivo. ' +
      'Libere espaço no dispositivo, remova outras HQs da estante, ou tente um arquivo menor.'
    );
  }
  return err;
}

/** Relata quanta cota de storage está disponível, quando o navegador suporta. */
export async function getStorageEstimate() {
  if (!navigator.storage?.estimate) return null;
  try {
    const { usage, quota } = await navigator.storage.estimate();
    return { usage, quota, available: quota - usage };
  } catch {
    return null;
  }
}

export const Storage = {
  /**
   * Salva (ou atualiza) uma HQ completa.
   * comic = { id, name, type, fileBlob, coverBlob, totalPages, lastPage, addedAt }
   */
  async saveComic(comic) {
    const store = await tx(STORE_COMICS, 'readwrite');
    try {
      return await promisify(store.put(comic));
    } catch (err) {
      throw friendlyStorageError(err);
    }
  },

  async getComic(id) {
    const store = await tx(STORE_COMICS, 'readonly');
    return promisify(store.get(id));
  },

  async getAllComics() {
    const store = await tx(STORE_COMICS, 'readonly');
    const all = await promisify(store.getAll());
    return all.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  },

  async deleteComic(id) {
    const store = await tx(STORE_COMICS, 'readwrite');
    return promisify(store.delete(id));
  },

  /** Atualiza apenas a última página lida, sem reescrever o blob inteiro. */
  async updateLastPage(id, lastPage) {
    const store = await tx(STORE_COMICS, 'readwrite');
    const comic = await promisify(store.get(id));
    if (!comic) return;
    comic.lastPage = lastPage;
    return promisify(store.put(comic));
  },

  async getPref(key, fallback = null) {
    const store = await tx(STORE_PREFS, 'readonly');
    const result = await promisify(store.get(key));
    return result ? result.value : fallback;
  },

  async setPref(key, value) {
    const store = await tx(STORE_PREFS, 'readwrite');
    return promisify(store.put({ key, value }));
  }
};
