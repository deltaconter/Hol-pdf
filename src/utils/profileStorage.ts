import { UserProfile } from '../types';

const PROFILE_CACHE_PREFIX = 'holpdf_user_profile_cache:';
const LEGACY_PROFILE_CACHE_KEY = 'holpdf_user_profile_cache';

let currentProfileUserId: string | null = null;

export const setProfileStorageUser = (userId: string | null): void => {
  currentProfileUserId = userId ? userId.trim() || null : null;
};

export const getProfileStorageUserId = (): string | null => currentProfileUserId;

export const loadStoredProfile = (): Partial<UserProfile> | null => {
  if (!currentProfileUserId) return null;
  if (typeof window === 'undefined' || !window.localStorage) return null;

  const userKey = `${PROFILE_CACHE_PREFIX}${currentProfileUserId}`;

  try {
    const raw = window.localStorage.getItem(userKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Partial<UserProfile>) : null;
    }

    // First use for a user without stored profile: migrate legacy global key once
    const legacyRaw = window.localStorage.getItem(LEGACY_PROFILE_CACHE_KEY);
    if (legacyRaw) {
      window.localStorage.setItem(userKey, legacyRaw);
      window.localStorage.removeItem(LEGACY_PROFILE_CACHE_KEY);
      const parsedLegacy = JSON.parse(legacyRaw);
      return parsedLegacy && typeof parsedLegacy === 'object'
        ? (parsedLegacy as Partial<UserProfile>)
        : null;
    }
  } catch (err) {
    console.warn('Could not load stored profile for user:', err);
  }

  return null;
};

export const saveStoredProfile = (profile: UserProfile): void => {
  if (!currentProfileUserId) return;
  if (typeof window === 'undefined' || !window.localStorage) return;

  try {
    const userKey = `${PROFILE_CACHE_PREFIX}${currentProfileUserId}`;
    window.localStorage.setItem(userKey, JSON.stringify(profile));
  } catch (err) {
    console.warn('Could not cache user profile to localStorage:', err);
  }
};

export const removeStoredProfile = (userId?: string): void => {
  const targetUserId = userId !== undefined ? userId : currentProfileUserId;
  if (!targetUserId) return;
  if (typeof window === 'undefined' || !window.localStorage) return;

  try {
    window.localStorage.removeItem(`${PROFILE_CACHE_PREFIX}${targetUserId}`);
  } catch (err) {
    console.warn('Could not remove stored profile from localStorage:', err);
  }
};
