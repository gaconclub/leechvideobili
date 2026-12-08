import type { LearnedVideoStyle } from '../types/bilibili';

const DB_NAME = 'bilibatch_studio_learned_styles_v1';
const DB_VERSION = 1;
const STORE_NAME = 'learned_styles';
const FALLBACK_LS_KEY = 'bilibatch_studio_learned_styles_fallback_v1';

function openLearnedStyleDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      resolve(null);
      return;
    }
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readFallbackLocalStorage(): LearnedVideoStyle[] {
  try {
    const raw = window.localStorage.getItem(FALLBACK_LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeFallbackLocalStorage(list: LearnedVideoStyle[]): void {
  try {
    // Store lightweight copy without oversized sampleFrames if quota is tight
    window.localStorage.setItem(FALLBACK_LS_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    try {
      const compact = list.slice(0, 50).map((s) => ({ ...s, sampleFrames: [] }));
      window.localStorage.setItem(FALLBACK_LS_KEY, JSON.stringify(compact));
    } catch {
      // Ignore quota exceeded
    }
  }
}

export async function loadLocalLearnedStyles(): Promise<LearnedVideoStyle[]> {
  const db = await openLearnedStyleDb();
  if (!db) {
    return readFallbackLocalStorage();
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = Array.isArray(req.result) ? (req.result as LearnedVideoStyle[]) : [];
        items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        db.close();
        if (items.length === 0) {
          resolve(readFallbackLocalStorage());
          return;
        }
        resolve(items);
      };
      req.onerror = () => {
        db.close();
        resolve(readFallbackLocalStorage());
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(readFallbackLocalStorage());
    }
  });
}

export async function upsertLocalLearnedStyle(record: LearnedVideoStyle): Promise<void> {
  if (!record?.id) return;
  const db = await openLearnedStyleDb();
  const curFallback = readFallbackLocalStorage().filter((s) => s.id !== record.id);
  writeFallbackLocalStorage([record, ...curFallback]);
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

export async function replaceLocalLearnedStyles(records: LearnedVideoStyle[]): Promise<void> {
  writeFallbackLocalStorage(records);
  const db = await openLearnedStyleDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      for (const item of records.slice(0, 50)) {
        if (item?.id && item?.promptDirective) {
          store.put(item);
        }
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

export async function deleteLocalLearnedStyle(id: string): Promise<void> {
  const cleanId = String(id || '').replace(/^learned:/, '').trim();
  if (!cleanId) return;
  writeFallbackLocalStorage(readFallbackLocalStorage().filter((s) => s.id !== cleanId));
  const db = await openLearnedStyleDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(cleanId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

export function mergeLearnedStyles(
  serverStyles: LearnedVideoStyle[],
  localStyles: LearnedVideoStyle[]
): {
  merged: LearnedVideoStyle[];
  missingOnServer: LearnedVideoStyle[];
} {
  const byId = new Map<string, LearnedVideoStyle>();
  const serverIds = new Set<string>();

  for (const s of serverStyles) {
    if (!s?.id || !s?.promptDirective) continue;
    serverIds.add(s.id);
    byId.set(s.id, s);
  }
  for (const ls of localStyles) {
    if (!ls?.id || !ls?.promptDirective) continue;
    if (!byId.has(ls.id)) {
      byId.set(ls.id, ls);
    }
  }

  const merged = Array.from(byId.values())
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50);

  const missingOnServer = merged.filter((item) => !serverIds.has(item.id));
  return { merged, missingOnServer };
}
