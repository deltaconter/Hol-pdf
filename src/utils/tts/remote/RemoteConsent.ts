import type { RemoteConsentRecord } from './RemoteTypes';

const CONSENT_STORAGE_PREFIX = 'holpdf_remote_tts_consent_v1_';
const memoryFallback = new Map<string, string>();

type ConsentListener = (records: RemoteConsentRecord[]) => void;
const listeners = new Set<ConsentListener>();

function normalizeUserId(userId?: string | null): string {
  const clean = (userId || '').trim();
  return clean || 'anon';
}

function normalizeDocumentId(documentId?: string | null): string {
  const clean = (documentId || '').trim();
  return clean || '';
}

function storageKeyForUser(userId?: string | null): string {
  return `${CONSENT_STORAGE_PREFIX}${normalizeUserId(userId)}`;
}

function getStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  if (
    typeof globalThis !== 'undefined' &&
    'localStorage' in globalThis &&
    globalThis.localStorage &&
    typeof globalThis.localStorage.getItem === 'function'
  ) {
    return globalThis.localStorage;
  }
  return {
    getItem: (key: string) => memoryFallback.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memoryFallback.set(key, value);
    },
    removeItem: (key: string) => {
      memoryFallback.delete(key);
    },
  };
}

function readRecords(userId?: string | null): RemoteConsentRecord[] {
  const store = getStorage();
  const key = storageKeyForUser(userId);
  try {
    const raw = store.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RemoteConsentRecord =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof item.userId === 'string' &&
        typeof item.documentId === 'string' &&
        typeof item.providerId === 'string' &&
        typeof item.providerTarget === 'string'
    );
  } catch {
    return [];
  }
}

function writeRecords(userId: string | null | undefined, records: RemoteConsentRecord[]): void {
  const store = getStorage();
  const key = storageKeyForUser(userId);
  try {
    if (records.length === 0) {
      store.removeItem(key);
    } else {
      store.setItem(key, JSON.stringify(records));
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
  listeners.forEach((cb) => {
    try {
      cb([...records]);
    } catch {
      // Ignore listener errors
    }
  });
}

/**
 * Checks whether explicit consent has been granted for this exact
 * (user, document, providerId, providerTarget) tuple.
 * Any change in provider ID or destination target automatically invalidates prior consent.
 */
export function hasRemoteTTSConsent(params: {
  userId?: string | null;
  documentId: string;
  providerId: string;
  providerTarget: string;
}): boolean {
  const docId = normalizeDocumentId(params.documentId);
  if (!docId || !params.providerId || !params.providerTarget) return false;
  const uid = normalizeUserId(params.userId);
  const records = readRecords(uid);
  return records.some(
    (rec) =>
      rec.userId === uid &&
      rec.documentId === docId &&
      rec.providerId === params.providerId &&
      rec.providerTarget === params.providerTarget
  );
}

export function grantRemoteTTSConsent(params: {
  userId?: string | null;
  documentId: string;
  providerId: string;
  providerVersion: string;
  providerTarget: string;
}): RemoteConsentRecord | null {
  const docId = normalizeDocumentId(params.documentId);
  if (!docId || !params.providerId || !params.providerTarget) return null;
  const uid = normalizeUserId(params.userId);
  const existing = readRecords(uid).filter(
    (rec) => !(rec.userId === uid && rec.documentId === docId)
  );
  const record: RemoteConsentRecord = {
    userId: uid,
    documentId: docId,
    providerId: params.providerId,
    providerVersion: params.providerVersion || '1.0.0',
    providerTarget: params.providerTarget,
    grantedAt: new Date().toISOString(),
  };
  writeRecords(uid, [...existing, record]);
  return record;
}

export function revokeRemoteTTSConsentForDocument(params: {
  userId?: string | null;
  documentId: string;
}): void {
  const docId = normalizeDocumentId(params.documentId);
  if (!docId) return;
  const uid = normalizeUserId(params.userId);
  const remaining = readRecords(uid).filter((rec) => rec.documentId !== docId);
  writeRecords(uid, remaining);
}

export function revokeAllRemoteTTSConsentsForProvider(params: {
  userId?: string | null;
  providerId: string;
}): void {
  const uid = normalizeUserId(params.userId);
  const remaining = readRecords(uid).filter((rec) => rec.providerId !== params.providerId);
  writeRecords(uid, remaining);
}

export function clearRemoteTTSConsentsForUser(userId?: string | null): void {
  writeRecords(normalizeUserId(userId), []);
}

export function listRemoteTTSConsents(userId?: string | null): RemoteConsentRecord[] {
  return readRecords(normalizeUserId(userId));
}

export function subscribeRemoteTTSConsents(callback: ConsentListener): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}
