import { DocumentItem, SearchResult, UserProfile } from '../types';

export const initialDocuments: DocumentItem[] = [];

export const searchResultsDocAi: SearchResult[] = [];

export const initialUserProfile: UserProfile = {
  name: 'Utilisateur',
  email: '',
  avatarUrl: '',
  isPremium: false,
  storageUsedMb: 0,
  storageTotalMb: 1024,
  studioHdMinutesUsed: 0,
  studioHdMinutesTotal: 30, // 30 min d'essai Studio HD offert
  billingCycleRenewsAt: '2026-10-30',
  darkMode: true,
  currentVoiceId: 'lucie',
  language: 'Français',
  stats: {
    totalReadingMinutes: 0,
    totalBooks: 0,
    highlightsCount: 0,
    weeklyStreak: 0,
  },
};
