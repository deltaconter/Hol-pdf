import { get, set, del, keys, clear, UseStore } from 'idb-keyval';
import { DocumentItem } from '../types';

const DB_PREFIX = 'holpdf-storage-v3-';
const DOC_STORE_NAME = 'documents';
const IMG_STORE_NAME = 'page-images';
const LEGACY_ADOPTED_FLAG = 'holpdf_legacy_adopted';
const LEGACY_DOCS_CACHE_KEY = 'holpdf_documents_cache';

let currentUserId: string | null = null;
let openDbInstance: IDBDatabase | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;
let dbOwnerUserId: string | null = null;
let connectionEpoch = 0;
let legacyAdoptionPromise: Promise<void> | null = null;

// Cleanup legacy / broken v1 databases from earlier iterations if they exist
if (typeof window !== 'undefined' && window.indexedDB) {
  try {
    indexedDB.deleteDatabase('holpdf-db');
    indexedDB.deleteDatabase('holpdf-docs-v1');
    indexedDB.deleteDatabase('holpdf-images-v1');
  } catch {
    // Ignore cleanup error
  }
}

const getDbName = (userId: string): string => `${DB_PREFIX}${userId}`;

function closeCurrentConnection(): void {
  connectionEpoch += 1;
  if (openDbInstance) {
    try {
      openDbInstance.close();
    } catch {
      // Ignore close error
    }
    openDbInstance = null;
  }
  dbPromise = null;
  dbOwnerUserId = null;
}

function deleteDatabaseAsync(dbName: string): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    try {
      const delReq = indexedDB.deleteDatabase(dbName);
      delReq.onsuccess = finish;
      delReq.onerror = finish;
      delReq.onblocked = () => {
        setTimeout(finish, 500);
      };
    } catch {
      finish();
    }
  });
}

function openOrRepairDatabase(dbName: string, expectedUserId?: string): Promise<IDBDatabase> {
  const epochAtStart = connectionEpoch;

  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB is not supported'));
      return;
    }

    const openReq = indexedDB.open(dbName, 1);

    openReq.onupgradeneeded = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains(DOC_STORE_NAME)) {
        db.createObjectStore(DOC_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(IMG_STORE_NAME)) {
        db.createObjectStore(IMG_STORE_NAME);
      }
    };

    openReq.onsuccess = () => {
      const db = openReq.result;

      if (expectedUserId !== undefined && (epochAtStart !== connectionEpoch || currentUserId !== expectedUserId)) {
        try {
          db.close();
        } catch {
          // Ignore
        }
        reject(new Error('Storage user changed'));
        return;
      }

      // Safeguard: verify that both stores actually exist in this database
      if (!db.objectStoreNames.contains(DOC_STORE_NAME) || !db.objectStoreNames.contains(IMG_STORE_NAME)) {
        db.close();
        const delReq = indexedDB.deleteDatabase(dbName);
        delReq.onsuccess = () => {
          const freshReq = indexedDB.open(dbName, 1);
          freshReq.onupgradeneeded = () => {
            const freshDb = freshReq.result;
            freshDb.createObjectStore(DOC_STORE_NAME);
            freshDb.createObjectStore(IMG_STORE_NAME);
          };
          freshReq.onsuccess = () => {
            const freshDb = freshReq.result;
            if (expectedUserId !== undefined && (epochAtStart !== connectionEpoch || currentUserId !== expectedUserId)) {
              try {
                freshDb.close();
              } catch {
                // Ignore
              }
              reject(new Error('Storage user changed'));
              return;
            }
            resolve(freshDb);
          };
          freshReq.onerror = () => reject(freshReq.error);
        };
        delReq.onerror = () => reject(delReq.error);
        return;
      }

      resolve(db);
    };

    openReq.onerror = () => {
      reject(openReq.error);
    };
  });
}

/**
 * Returns a reliable connection to the current user's IndexedDB database, ensuring all object stores exist.
 */
function getDatabase(): Promise<IDBDatabase> {
  const userId = currentUserId;
  if (!userId) {
    return Promise.reject(new Error('No active storage user'));
  }

  if (dbPromise && dbOwnerUserId === userId) {
    return dbPromise;
  }

  const dbName = getDbName(userId);
  dbOwnerUserId = userId;
  dbPromise = openOrRepairDatabase(dbName, userId)
    .then((db) => {
      if (currentUserId !== userId) {
        try {
          db.close();
        } catch {
          // Ignore
        }
        throw new Error('Storage user changed');
      }

      openDbInstance = db;
      db.onclose = () => {
        if (openDbInstance === db) {
          openDbInstance = null;
          dbPromise = null;
          dbOwnerUserId = null;
        }
      };
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore
        }
        if (openDbInstance === db) {
          openDbInstance = null;
          dbPromise = null;
          dbOwnerUserId = null;
        }
      };

      return db;
    })
    .catch((err) => {
      if (dbOwnerUserId === userId) {
        dbPromise = null;
        dbOwnerUserId = null;
        openDbInstance = null;
      }
      throw err;
    });

  return dbPromise;
}

/**
 * Custom store wrapper compatible with idb-keyval UseStore
 */
function createSafeStore(storeName: string): UseStore {
  return (txMode, callback) => {
    return getDatabase().then((db) => {
      const tx = db.transaction(storeName, txMode);
      return callback(tx.objectStore(storeName));
    });
  };
}

const docStore = createSafeStore(DOC_STORE_NAME);
const imageStore = createSafeStore(IMG_STORE_NAME);

/**
 * Set the active user ID for IndexedDB storage (closes open connection and resets cached promises).
 */
export const setStorageUser = (userId: string | null): void => {
  const normalized = userId ? userId.trim() || null : null;
  closeCurrentConnection();
  currentUserId = normalized;
};

/**
 * Get the active user ID for IndexedDB storage.
 */
export const getStorageUserId = (): string | null => currentUserId;

/**
 * Delete a specific user's IndexedDB database regardless of which user is currently active.
 */
export const deleteUserStorage = async (userId: string): Promise<void> => {
  const normalized = userId?.trim();
  if (!normalized) return;

  if (currentUserId === normalized) {
    closeCurrentConnection();
  }

  await deleteDatabaseAsync(getDbName(normalized));
};

function readAllStoreEntries(
  db: IDBDatabase,
  storeName: string
): Promise<Array<{ key: IDBValidKey; value: any }>> {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(storeName)) {
      resolve([]);
      return;
    }

    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const entries: Array<{ key: IDBValidKey; value: any }> = [];
    const cursorReq = store.openCursor();

    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        entries.push({ key: cursor.key, value: cursor.value });
        cursor.continue();
      }
    };

    cursorReq.onerror = () => reject(cursorReq.error);
    tx.oncomplete = () => resolve(entries);
    tx.onerror = () => reject(tx.error);
  });
}

function writeAllStoreEntries(
  db: IDBDatabase,
  storeName: string,
  entries: Array<{ key: IDBValidKey; value: any }>
): Promise<void> {
  if (entries.length === 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const entry of entries) {
      store.put(entry.value, entry.key);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function openExistingLegacyDatabase(legacyDbName: string): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) return null;

  if (typeof indexedDB.databases === 'function') {
    try {
      const list = await indexedDB.databases();
      const exists = list.some((info) => info.name === legacyDbName);
      if (!exists) return null;
    } catch {
      // Fallback to open probe below
    }
  }

  return new Promise<IDBDatabase | null>((resolve) => {
    let createdFromScratch = false;
    const req = indexedDB.open(legacyDbName);

    req.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        createdFromScratch = true;
        try {
          req.transaction?.abort();
        } catch {
          // Ignore abort error
        }
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      if (createdFromScratch) {
        try {
          db.close();
        } catch {
          // Ignore
        }
        resolve(null);
        return;
      }
      resolve(db);
    };

    req.onerror = () => resolve(null);
  });
}

/**
 * One-time migration from the legacy shared IndexedDB ("holpdf-storage-v2") to the first connected user's DB.
 */
export const adoptLegacyStorageForUser = async (userId: string): Promise<void> => {
  const normalized = userId?.trim();
  if (!normalized) return;
  if (typeof window === 'undefined' || !window.indexedDB) return;

  if (legacyAdoptionPromise) {
    return legacyAdoptionPromise;
  }

  legacyAdoptionPromise = (async () => {
    try {
      if (window.localStorage?.getItem(LEGACY_ADOPTED_FLAG)) {
        return;
      }
    } catch {
      // Ignore storage check error
    }

    const LEGACY_DB_NAME = 'holpdf-storage-v2';
    let legacyDb: IDBDatabase | null = null;
    let targetDb: IDBDatabase | null = null;

    try {
      legacyDb = await openExistingLegacyDatabase(LEGACY_DB_NAME);

      if (legacyDb) {
        const docEntries = await readAllStoreEntries(legacyDb, DOC_STORE_NAME);
        const imageEntries = await readAllStoreEntries(legacyDb, IMG_STORE_NAME);

        legacyDb.close();
        legacyDb = null;

        if (docEntries.length > 0 || imageEntries.length > 0) {
          targetDb = await openOrRepairDatabase(getDbName(normalized));
          await writeAllStoreEntries(targetDb, DOC_STORE_NAME, docEntries);
          await writeAllStoreEntries(targetDb, IMG_STORE_NAME, imageEntries);
          targetDb.close();
          targetDb = null;
        }

        await deleteDatabaseAsync(LEGACY_DB_NAME);
      }

      if (window.localStorage) {
        try {
          window.localStorage.removeItem(LEGACY_DOCS_CACHE_KEY);
          window.localStorage.setItem(LEGACY_ADOPTED_FLAG, '1');
        } catch {
          // Ignore storage error
        }
      }
    } catch (err) {
      console.warn('Erreur lors de l’adoption de l’ancien stockage :', err);
    } finally {
      if (legacyDb) {
        try {
          legacyDb.close();
        } catch {
          // Ignore
        }
      }
      if (targetDb) {
        try {
          targetDb.close();
        } catch {
          // Ignore
        }
      }
      legacyAdoptionPromise = null;
    }
  })();

  return legacyAdoptionPromise;
};

/**
 * Remove pageImageUrl base64 from memory objects to keep state lightweight
 */
export const stripPageImages = (doc: DocumentItem): DocumentItem => {
  const cleanDoc = { ...doc };
  if (cleanDoc.content && cleanDoc.content.pageImageUrl) {
    const { pageImageUrl, ...restContent } = cleanDoc.content;
    cleanDoc.content = restContent as any;
  }
  if (Array.isArray(cleanDoc.pages)) {
    cleanDoc.pages = cleanDoc.pages.map((p) => {
      if (p.pageImageUrl) {
        const { pageImageUrl, ...rest } = p;
        return rest as any;
      }
      return p;
    });
  }
  return cleanDoc;
};

/**
 * Save a document into IndexedDB (metadata + text only, no pageImageUrl)
 */
export const saveDocument = async (doc: DocumentItem): Promise<void> => {
  if (!currentUserId) return;
  try {
    const cleanDoc = stripPageImages(doc);
    await set(doc.id, cleanDoc, docStore);
  } catch (err) {
    console.warn('Could not save document to IndexedDB:', err);
    throw err;
  }
};

/**
 * Load all documents stored in IndexedDB for the current user
 */
export const loadAllDocuments = async (): Promise<DocumentItem[]> => {
  if (!currentUserId) return [];
  try {
    const docKeys = await keys(docStore);
    const docs: DocumentItem[] = [];
    for (const key of docKeys) {
      try {
        const doc = await get<DocumentItem>(key, docStore);
        if (doc) docs.push(doc);
      } catch (err) {
        console.warn(`Could not load document ${key}:`, err);
      }
    }
    return docs;
  } catch (err) {
    console.warn('Error loading documents from IndexedDB:', err);
    return [];
  }
};

/**
 * Delete a document from the current user's IndexedDB and all associated page images
 */
export const deleteDocument = async (id: string): Promise<void> => {
  if (!currentUserId) return;
  try {
    await del(id, docStore);
  } catch (e) {
    console.warn('Error deleting document from docStore:', e);
  }
  try {
    const imgKeys = await keys(imageStore);
    for (const key of imgKeys) {
      if (typeof key === 'string' && key.startsWith(`${id}:`)) {
        await del(key, imageStore);
      }
    }
  } catch (e) {
    console.warn('Error cleaning up page images from IndexedDB:', e);
  }
};

/**
 * Clear all documents and page images from the current user's IndexedDB database only
 */
export const clearAllDocuments = async (): Promise<void> => {
  if (!currentUserId) return;
  try {
    await clear(docStore);
  } catch (e) {
    console.warn('Error clearing documents from IndexedDB:', e);
  }
  try {
    await clear(imageStore);
  } catch (e) {
    console.warn('Error clearing page images from IndexedDB:', e);
  }
};

/**
 * Save a page image as a raw Blob in IndexedDB for the current user
 */
export const savePageImage = async (docId: string, page: number, blob: Blob): Promise<void> => {
  if (!currentUserId) return;
  try {
    const key = `${docId}:${page}`;
    await set(key, blob, imageStore);
  } catch (err) {
    console.warn('Error saving page image to IndexedDB:', err);
  }
};

/**
 * Retrieve a page image as an Object URL (to be revoked by caller when no longer needed)
 */
export const getPageImage = async (docId: string, page: number): Promise<string | null> => {
  if (!currentUserId) return null;
  try {
    const key = `${docId}:${page}`;
    const blob = await get<Blob>(key, imageStore);
    if (!blob) return null;
    return URL.createObjectURL(blob);
  } catch (err) {
    console.warn('Error retrieving page image from IndexedDB:', err);
    return null;
  }
};

/**
 * Estimate storage quota and usage
 */
export const estimateStorage = async (): Promise<{ usage: number; quota: number; percent: number }> => {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    try {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      const percent = quota > 0 ? Math.round((usage / quota) * 100) : 0;
      return { usage, quota, percent };
    } catch (e) {
      console.warn('Could not estimate storage:', e);
    }
  }
  return { usage: 0, quota: 0, percent: 0 };
};

/**
 * Request persistent storage
 */
export const requestStoragePersistence = async (): Promise<boolean> => {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
    try {
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
};
