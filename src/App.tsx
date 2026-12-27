import React, { useState } from 'react';
import type { User as SupabaseUser } from '@supabase/supabase-js';
import { initialUserProfile } from './data/mockData';
import { DocumentItem, VoiceOption, UserProfile, AppScreen, SearchResult } from './types';
import { SplashScreen } from './screens/SplashScreen';
import { LoginScreen } from './screens/LoginScreen';
import { HomeScreen } from './screens/HomeScreen';
import { ReaderScreen } from './screens/ReaderScreen';
import { SearchScreen } from './screens/SearchScreen';
import { AudioPlayerScreen } from './screens/AudioPlayerScreen';
import { VoiceSelectorScreen } from './screens/VoiceSelectorScreen';
import { LibraryScreen } from './screens/LibraryScreen';
import { ProfileScreen } from './screens/ProfileScreen';
import { HistoryScreen } from './screens/HistoryScreen';
import { ImportModal } from './components/ImportModal';
import { PremiumModal } from './components/PremiumModal';
import { AskTheBookModal } from './components/AskTheBookModal';
import { getDocumentFullContext, getDocumentPageContent } from './utils/documentPages';
import { speechController } from './utils/audioSpeech';
import {
  getDefaultVoiceOption,
  ensureVoicesLoaded,
  subscribeToVoices,
} from './utils/browserVoices';
import {
  findCatalogVoiceOptionById,
  removeStoredVoicePreferences,
  resolveVoiceOptionForPlayback,
  setVoicePreferencesUser,
} from './utils/voices';
import { continuousPlayback } from './utils/continuousPlayback';
import { PREMIUM_ENABLED } from './config';
import {
  getSupabase,
  readStoredSession,
  syncDocumentToSupabase,
  deleteDocumentFromSupabase,
} from './utils/supabaseClient';
import {
  saveDocument,
  loadAllDocuments,
  deleteDocument,
  requestStoragePersistence,
  stripPageImages,
  setStorageUser,
  deleteUserStorage,
  adoptLegacyStorageForUser,
} from './utils/documentStore';
import {
  setProfileStorageUser,
  getProfileStorageUserId,
  loadStoredProfile,
  saveStoredProfile,
  removeStoredProfile,
} from './utils/profileStorage';
import { AlertTriangle, X } from 'lucide-react';
import { registerNeuralDiagnosticsHooks } from './utils/tts/local/localDiagnostics';
import {
  getDefaultRemoteVoiceOption,
  getMainRemoteEngine,
  getRemoteVoiceById,
  isRemoteTTSEnabled,
  isRemoteVoiceId,
  remoteVoiceToVoiceOption,
} from './utils/tts/remote';

registerNeuralDiagnosticsHooks();

if (isRemoteTTSEnabled()) {
  continuousPlayback.setEngine(getMainRemoteEngine());
}

const getDefaultVoice = (): VoiceOption =>
  isRemoteTTSEnabled() ? getDefaultRemoteVoiceOption() : getDefaultVoiceOption();

export default function App() {
  const [currentScreen, setCurrentScreen] = useState<AppScreen>('splash');
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [activeDocument, setActiveDocument] = useState<DocumentItem | null>(null);
  const [currentVoice, setCurrentVoice] = useState<VoiceOption>(getDefaultVoice);
  const [userProfile, setUserProfile] = useState<UserProfile>(initialUserProfile);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isPremiumModalOpen, setIsPremiumModalOpen] = useState(false);
  const [askTheBookDoc, setAskTheBookDoc] = useState<DocumentItem | null>(null);
  const [storageErrorToast, setStorageErrorToast] = useState<string | null>(null);
  const [hasValidSession, setHasValidSession] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [isLibraryLoading, setIsLibraryLoading] = useState(false);
  const [voiceReturnScreen, setVoiceReturnScreen] = useState<'audio' | 'reader' | 'profile'>('audio');
  const [comparatorInitialVoiceIds, setComparatorInitialVoiceIds] = useState<string[] | undefined>(undefined);
  const [openComparatorOnMount, setOpenComparatorOnMount] = useState(false);

  const currentScreenRef = React.useRef<AppScreen>(currentScreen);
  currentScreenRef.current = currentScreen;
  const currentUserIdRef = React.useRef<string | null>(null);
  const lastActiveUserIdRef = React.useRef<string | null>(null);
  const initializedAuthRef = React.useRef(false);
  const authTransitionQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const skipNextProfileCacheRef = React.useRef(false);
  const requestedPersistThisSessionRef = React.useRef(false);
  const currentVoiceIdPrefRef = React.useRef<string>(userProfile.currentVoiceId || '');

  React.useEffect(() => {
    currentVoiceIdPrefRef.current = userProfile.currentVoiceId || '';
  }, [userProfile.currentVoiceId]);

  const resolveAppVoice = React.useCallback(
    (preferredId?: string | null, previousVoice?: VoiceOption): VoiceOption => {
      const cleanPref = preferredId && preferredId !== 'default' ? preferredId : null;
      if (isRemoteTTSEnabled()) {
        if (cleanPref && isRemoteVoiceId(cleanPref)) {
          const remoteVoice = getRemoteVoiceById(cleanPref);
          if (remoteVoice) {
            return remoteVoiceToVoiceOption(remoteVoice);
          }
          // Preserve explicit unavailable ID without silent replacement
          return {
            id: cleanPref,
            name: cleanPref,
            tone: 'Naturelle',
            engine: 'remote',
            isPremiumOnly: false,
            isGeminiHd: false,
            language: previousVoice?.language || 'fr-FR',
            rate: 1,
            pitch: 1,
          };
        }
        return getDefaultRemoteVoiceOption();
      }
      if (cleanPref) {
        const { resolution, voiceOption } = resolveVoiceOptionForPlayback({
          explicitVoiceId: cleanPref,
          targetLanguage: previousVoice?.language || null,
        });
        if (resolution.canSpeak && voiceOption) {
          return voiceOption;
        }
        // Preserve saved preference ID cleanly when voice is unavailable or temporarily absent
        if (previousVoice && previousVoice.id === cleanPref) {
          return previousVoice;
        }
        return {
          id: cleanPref,
          name: cleanPref,
          tone: 'Standard',
          engine: 'browser',
          isPremiumOnly: false,
          isGeminiHd: false,
          language: previousVoice?.language || 'fr-FR',
          rate: 1,
          pitch: 1,
        };
      }

      if (previousVoice && previousVoice.id !== 'default') {
        const stillAvailable = findCatalogVoiceOptionById(previousVoice.id);
        if (stillAvailable) return stillAvailable;
        return previousVoice;
      }

      const { voiceOption } = resolveVoiceOptionForPlayback({
        targetLanguage: previousVoice?.language || null,
        selectionMode: 'automatic',
      });
      return voiceOption || getDefaultVoiceOption();
    },
    []
  );

  const handleSelectVoice = React.useCallback((voice: VoiceOption) => {
    setCurrentVoice(voice);
    setUserProfile((prev) => ({ ...prev, currentVoiceId: voice.id }));
  }, []);

  React.useEffect(() => {
    const syncLoadedVoices = () => {
      const prefId = currentVoiceIdPrefRef.current;
      setCurrentVoice((prev) => resolveAppVoice(prefId, prev));
    };

    void ensureVoicesLoaded().then(syncLoadedVoices);
    return subscribeToVoices(syncLoadedVoices);
  }, [resolveAppVoice]);

  const saveDebounceTimers = React.useRef<
    Map<string, { timer: ReturnType<typeof setTimeout>; doc: DocumentItem }>
  >(new Map());

  // Flush any pending debounced document saves into the outgoing user's database
  const flushPendingDocumentSaves = React.useCallback(async () => {
    const pendingEntries = Array.from(saveDebounceTimers.current.values());
    saveDebounceTimers.current.clear();

    for (const entry of pendingEntries) {
      clearTimeout(entry.timer);
    }

    await Promise.all(
      pendingEntries.map(async (entry) => {
        try {
          await saveDocument(entry.doc);
        } catch (err) {
          console.warn('Error flushing pending document save:', err);
        }
      })
    );
  }, []);

  // Debounced save for individual modified documents (500 ms)
  const queueSaveDocument = React.useCallback((doc: DocumentItem) => {
    const existing = saveDebounceTimers.current.get(doc.id);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(async () => {
      saveDebounceTimers.current.delete(doc.id);
      try {
        await saveDocument(doc);
      } catch (err: any) {
        console.error('Failed to save document to IndexedDB:', err);
        setStorageErrorToast(
          err?.name === 'QuotaExceededError'
            ? 'Espace de stockage saturé. Supprimez des documents pour libérer de la place.'
            : 'Échec de la sauvegarde locale du document.'
        );
      }
    }, 500);

    saveDebounceTimers.current.set(doc.id, { timer, doc });
  }, []);

  const handleOpenAskTheBook = React.useCallback((doc?: DocumentItem | null) => {
    const target = doc || activeDocument || documents[0] || null;
    if (target) {
      setActiveDocument(target);
      setAskTheBookDoc(target);
    }
  }, [activeDocument, documents]);

  // Synchronize dark/light theme on document root
  React.useEffect(() => {
    if (userProfile.darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [userProfile.darkMode]);

  // Save profile to per-user local cache only when a user is authenticated
  React.useEffect(() => {
    if (skipNextProfileCacheRef.current) {
      skipNextProfileCacheRef.current = false;
      return;
    }
    if (!currentUserId || getProfileStorageUserId() !== currentUserId) {
      return;
    }
    saveStoredProfile(userProfile);
  }, [userProfile, currentUserId]);

  const ensurePersistentStorageOnce = React.useCallback(async () => {
    if (requestedPersistThisSessionRef.current) return;
    requestedPersistThisSessionRef.current = true;
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.storage &&
        typeof navigator.storage.persist === 'function'
      ) {
        await navigator.storage.persist();
      }
    } catch {
      // Ignore silently if unsupported or declined
    }
  }, []);

  const scheduleUserSwitch = React.useCallback(
    (
      nextUserId: string | null,
      sessionUser: SupabaseUser | null,
      options?: { explicitSignOut?: boolean }
    ) => {
      const normalizedNext = nextUserId ? nextUserId.trim() || null : null;
      if (initializedAuthRef.current && currentUserIdRef.current === normalizedNext) {
        if (normalizedNext && currentScreenRef.current === 'login') {
          setCurrentScreen('home');
        }
        return;
      }

      const prevUserId = currentUserIdRef.current;
      initializedAuthRef.current = true;
      currentUserIdRef.current = normalizedNext;
      if (normalizedNext) {
        lastActiveUserIdRef.current = normalizedNext;
        setIsLibraryLoading(true);
        if (currentScreenRef.current === 'login') {
          setCurrentScreen('home');
        }
      } else {
        setIsLibraryLoading(false);
      }

      const shouldNavigateToLogin =
        normalizedNext === null && (prevUserId !== null || Boolean(options?.explicitSignOut));

      authTransitionQueueRef.current = authTransitionQueueRef.current.then(async () => {
        // 2.a Flush outgoing user's debounced saves BEFORE switching databases
        await flushPendingDocumentSaves();

        // 2.b Stop ongoing audio playback and clear outgoing user's remote audio cache/consent
        continuousPlayback.stop();
        speechController.stop();
        if (prevUserId && isRemoteTTSEnabled()) {
          getMainRemoteEngine().clearUserData(prevUserId);
        }
        continuousPlayback.setActiveUserId(normalizedNext);
        setIsImportModalOpen(false);
        setIsPremiumModalOpen(false);
        setAskTheBookDoc(null);

        // 2.c Reset React state
        skipNextProfileCacheRef.current = true;
        setDocuments([]);
        setActiveDocument(null);
        setAskTheBookDoc(null);
        const defaultVoice = getDefaultVoice();
        setCurrentVoice(defaultVoice);
        setUserProfile(initialUserProfile);

        // 2.d Switch to incoming user B
        if (normalizedNext) {
          setCurrentUserId(normalizedNext);
          setHasValidSession(true);
          setStorageUser(normalizedNext);
          setProfileStorageUser(normalizedNext);
          setVoicePreferencesUser(normalizedNext);

          try {
            await adoptLegacyStorageForUser(normalizedNext);
            if (currentUserIdRef.current !== normalizedNext) return;

            const storedDocs = await loadAllDocuments();
            if (currentUserIdRef.current !== normalizedNext) return;

            setDocuments(storedDocs);
            setActiveDocument(storedDocs.length > 0 ? storedDocs[0] : null);
            setIsLibraryLoading(false);
            void ensurePersistentStorageOnce();
          } catch (err: any) {
            console.warn('Erreur lors du chargement du stockage utilisateur:', err);
            if (currentUserIdRef.current === normalizedNext) {
              setIsLibraryLoading(false);
            }
            if (err?.name === 'QuotaExceededError') {
              setStorageErrorToast('Espace de stockage saturé. Impossible d’enregistrer.');
            }
          }

          if (currentUserIdRef.current !== normalizedNext) return;

          const cachedProfile = loadStoredProfile();
          const sessionEmail = sessionUser?.email || '';
          const sessionName =
            sessionUser?.user_metadata?.full_name ||
            sessionUser?.user_metadata?.name ||
            sessionEmail.split('@')[0] ||
            'Utilisateur';

          const mergedProfile: UserProfile = {
            ...initialUserProfile,
            ...(cachedProfile || {}),
            email: sessionEmail || cachedProfile?.email || '',
            name:
              cachedProfile?.name && cachedProfile.name !== 'Utilisateur'
                ? cachedProfile.name
                : sessionName,
          };

          const restoredVoice = resolveAppVoice(mergedProfile.currentVoiceId);
          setCurrentVoice(restoredVoice);
          setUserProfile(mergedProfile);
        } else {
          // 2.e Signed out / no user
          setCurrentUserId(null);
          setHasValidSession(false);
          setIsLibraryLoading(false);
          setStorageUser(null);
          setProfileStorageUser(null);
          setVoicePreferencesUser(null);

          if (shouldNavigateToLogin && currentUserIdRef.current === null) {
            setCurrentScreen('login');
          }
        }
      });
    },
    [flushPendingDocumentSaves, ensurePersistentStorageOnce, resolveAppVoice]
  );

  // If user is on login screen and a valid session becomes active, navigate to home
  React.useEffect(() => {
    if (currentScreen === 'login' && currentUserIdRef.current) {
      setCurrentScreen('home');
    }
  }, [currentScreen, currentUserId]);

  // Check Supabase session on startup and subscribe to auth changes
  React.useEffect(() => {
    const stored = readStoredSession();
    if (stored) {
      scheduleUserSwitch(stored.userId, stored.user);
    }

    const client = getSupabase();
    if (!client) {
      if (!stored) {
        scheduleUserSwitch(null, null);
      }
      return;
    }

    client.auth
      .getSession()
      .then(({ data }) => {
        const user = data?.session?.user || null;
        if (user) {
          scheduleUserSwitch(user.id, user);
        } else if (!readStoredSession()) {
          scheduleUserSwitch(null, null);
        }
      })
      .catch(() => {
        if (!readStoredSession()) {
          scheduleUserSwitch(null, null);
        }
      });

    const { data: authListener } = client.auth.onAuthStateChange((event, session) => {
      if (event === 'TOKEN_REFRESHED') {
        return;
      }

      if (event === 'SIGNED_OUT') {
        scheduleUserSwitch(null, null, { explicitSignOut: true });
        return;
      }

      if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION') {
        const user = session?.user || null;
        if (user) {
          scheduleUserSwitch(user.id, user);
        } else if (!readStoredSession()) {
          scheduleUserSwitch(null, null);
        }
      }
    });

    return () => {
      authListener?.subscription?.unsubscribe();
    };
  }, [scheduleUserSwitch]);

  const handleSelectDocument = (doc: DocumentItem) => {
    setActiveDocument(doc);
    setCurrentScreen('reader');
  };

  const handleOpenAudio = (doc: DocumentItem) => {
    setActiveDocument(doc);
    setCurrentScreen('audio');
  };

  const handleSelectSearchResult = (result: SearchResult) => {
    const targetDoc = documents.find((d) => result.id.startsWith(d.id)) || activeDocument || documents[0];
    if (targetDoc) {
      setActiveDocument({
        ...targetDoc,
        progressPage: result.page,
      });
      setCurrentScreen('reader');
    }
  };

  const handleToggleFavorite = (id: string) => {
    setDocuments((prev) => {
      let target: DocumentItem | undefined;
      const updated = prev.map((d) => {
        if (d.id === id) {
          target = { ...d, isFavorite: !d.isFavorite };
          return target;
        }
        return d;
      });
      if (target) {
        queueSaveDocument(target);
        syncDocumentToSupabase(target);
      }
      return updated;
    });
  };

  const handleDeleteDocument = async (id: string) => {
    setDocuments((prev) => prev.filter((d) => d.id !== id));
    if (isRemoteTTSEnabled()) {
      getMainRemoteEngine().clearDocumentData(id);
    }
    try {
      await deleteDocument(id);
    } catch (err) {
      console.warn('Error deleting document from IndexedDB:', err);
    }
    deleteDocumentFromSupabase(id);
  };

  const handleImportDocument = async (newDoc: DocumentItem) => {
    const cleanDoc = stripPageImages(newDoc);
    setDocuments((prev) => [cleanDoc, ...prev]);
    setActiveDocument(cleanDoc);
    try {
      await saveDocument(cleanDoc);
      await requestStoragePersistence();
    } catch (err: any) {
      console.error('Error saving imported document to IndexedDB:', err);
      setStorageErrorToast(
        err?.name === 'QuotaExceededError'
          ? 'Espace de stockage saturé. Le document n’a pas pu être sauvegardé.'
          : 'Erreur lors de la sauvegarde du document.'
      );
    }
    syncDocumentToSupabase(cleanDoc);
    setCurrentScreen('reader');
  };

  const handleUpdateProgressPage = React.useCallback(
    (docId: string, page: number) => {
      let updatedTarget: DocumentItem | null = null;
      setDocuments((prev) => {
        const existing = prev.find((d) => d.id === docId);
        if (existing && existing.progressPage === page) return prev;
        const updated = prev.map((d) => {
          if (d.id === docId) {
            updatedTarget = { ...d, progressPage: page };
            return updatedTarget;
          }
          return d;
        });
        return updated;
      });
      if (updatedTarget) {
        queueSaveDocument(updatedTarget);
        syncDocumentToSupabase(updatedTarget);
      }
      setActiveDocument((prev) => {
        if (!prev) return null;
        if (prev.id === docId && prev.progressPage === page) return prev;
        return prev.id === docId ? { ...prev, progressPage: page } : prev;
      });
    },
    [queueSaveDocument]
  );

  const handleActiveDocProgress = React.useCallback(
    (page: number) => {
      if (activeDocument?.id) {
        handleUpdateProgressPage(activeDocument.id, page);
      }
    },
    [activeDocument?.id, handleUpdateProgressPage]
  );

  const handleResetReadingMinutes = React.useCallback(() => {
    setUserProfile((prev) => ({
      ...prev,
      stats: {
        ...prev.stats,
        totalReadingMinutes: 0,
      },
    }));
  }, []);

  const handleClearHistory = React.useCallback(() => {
    setDocuments((prev) =>
      prev.map((d) => ({
        ...d,
        progressPage: 1,
        lastRead: 'Non débuté',
      }))
    );
  }, []);

  // Accumulate reading minutes dynamically when reading or listening
  React.useEffect(() => {
    if (currentScreen !== 'reader' && currentScreen !== 'audio') return;

    const timer = setInterval(() => {
      setUserProfile((prev) => ({
        ...prev,
        stats: {
          ...prev.stats,
          totalReadingMinutes: (prev.stats?.totalReadingMinutes || 0) + 1,
        },
      }));
    }, 60000);

    return () => clearInterval(timer);
  }, [currentScreen]);

  // Render current active screen full screen
  const renderCurrentScreen = () => {
    switch (currentScreen) {
      case 'splash':
        return (
          <SplashScreen
            onFinish={() => {
              if (currentUserIdRef.current) {
                setCurrentScreen('home');
              } else {
                setCurrentScreen('login');
              }
            }}
          />
        );
      case 'login':
        return (
          <LoginScreen
            userProfile={userProfile}
            onLoginSuccess={() => {
              setHasValidSession(true);
              const client = getSupabase();
              client?.auth.getSession().then(({ data }) => {
                const user = data?.session?.user || null;
                if (user) {
                  scheduleUserSwitch(user.id, user);
                }
              });
              setCurrentScreen('home');
            }}
          />
        );
      case 'home':
        return (
          <HomeScreen
            documents={documents}
            userProfile={userProfile}
            isLibraryLoading={isLibraryLoading}
            onSelectDocument={handleSelectDocument}
            onOpenAudio={handleOpenAudio}
            onOpenAskTheBook={handleOpenAskTheBook}
            onNavigate={setCurrentScreen}
            onOpenUpload={() => setIsImportModalOpen(true)}
            onToggleFavorite={handleToggleFavorite}
            onDeleteDocument={handleDeleteDocument}
          />
        );
      case 'reader':
        return (
          <ReaderScreen
            document={activeDocument}
            currentVoice={currentVoice}
            userProfile={userProfile}
            onUpdateUserProfile={(updated) =>
              setUserProfile((prev) => ({ ...prev, ...updated }))
            }
            onBack={() => setCurrentScreen('home')}
            onNavigate={setCurrentScreen}
            onOpenAudio={handleOpenAudio}
            onOpenVoiceSelector={() => {
              setVoiceReturnScreen('reader');
              setOpenComparatorOnMount(false);
              setCurrentScreen('voices');
            }}
            onOpenVoiceComparator={(ids) => {
              setVoiceReturnScreen('reader');
              setComparatorInitialVoiceIds(ids);
              setOpenComparatorOnMount(true);
              setCurrentScreen('voices');
            }}
            onUpdateProgressPage={handleActiveDocProgress}
            onSelectVoice={handleSelectVoice}
            onOpenUpload={() => setIsImportModalOpen(true)}
          />
        );
      case 'audio':
        return (
          <AudioPlayerScreen
            document={activeDocument}
            currentVoice={currentVoice}
            onBack={() => setCurrentScreen('home')}
            onNavigate={setCurrentScreen}
            onOpenVoiceSelector={() => {
              setVoiceReturnScreen('audio');
              setOpenComparatorOnMount(false);
              setCurrentScreen('voices');
            }}
            onOpenVoiceComparator={(ids) => {
              setVoiceReturnScreen('audio');
              setComparatorInitialVoiceIds(ids);
              setOpenComparatorOnMount(true);
              setCurrentScreen('voices');
            }}
            onOpenAskTheBook={handleOpenAskTheBook}
            onUpdateProgressPage={handleActiveDocProgress}
            onSelectVoice={handleSelectVoice}
            onOpenUpload={() => setIsImportModalOpen(true)}
          />
        );
      case 'voices': {
        const excerptText = activeDocument
          ? getDocumentPageContent(activeDocument, activeDocument.progressPage || 1)
              .paragraphs.map((p) => p.text)
              .join(' ')
              .slice(0, 420)
          : null;
        return (
          <VoiceSelectorScreen
            selectedVoice={currentVoice}
            onSelectVoice={handleSelectVoice}
            onBack={() => setCurrentScreen(voiceReturnScreen)}
            userProfile={userProfile}
            onOpenPremium={PREMIUM_ENABLED ? () => setIsPremiumModalOpen(true) : undefined}
            activeDocumentExcerpt={excerptText}
            targetLanguage={currentVoice.language}
            initialCompareVoiceIds={comparatorInitialVoiceIds}
            openComparatorOnMount={openComparatorOnMount}
            onConsumeComparatorOpen={() => setOpenComparatorOnMount(false)}
          />
        );
      }
      case 'library':
        return (
          <LibraryScreen
            documents={documents}
            onSelectDocument={handleSelectDocument}
            onOpenAskTheBook={handleOpenAskTheBook}
            onNavigate={setCurrentScreen}
            onOpenUpload={() => setIsImportModalOpen(true)}
            onToggleFavorite={handleToggleFavorite}
          />
        );
      case 'history':
        return (
          <HistoryScreen
            documents={documents}
            userProfile={userProfile}
            onSelectDocument={handleSelectDocument}
            onOpenAudio={handleOpenAudio}
            onNavigate={setCurrentScreen}
            onOpenUpload={() => setIsImportModalOpen(true)}
            onResetReadingMinutes={handleResetReadingMinutes}
            onClearHistory={handleClearHistory}
          />
        );
      case 'search':
        return (
          <SearchScreen
            currentDocument={activeDocument || undefined}
            documents={documents}
            onSelectResult={handleSelectSearchResult}
            onBack={() => setCurrentScreen('home')}
          />
        );
      case 'profile':
        return (
          <ProfileScreen
            userProfile={userProfile}
            currentVoice={currentVoice}
            isAuthenticated={hasValidSession}
            onNavigate={setCurrentScreen}
            onOpenUpload={() => setIsImportModalOpen(true)}
            onOpenVoiceSelector={() => {
              setVoiceReturnScreen('profile');
              setCurrentScreen('voices');
            }}
            onUpdateUserProfile={(updated) =>
              setUserProfile((prev) => ({ ...prev, ...updated }))
            }
            onAccountDeleted={(deletedUserId) => {
              const targetId =
                deletedUserId || lastActiveUserIdRef.current || currentUserIdRef.current;

              for (const entry of saveDebounceTimers.current.values()) {
                clearTimeout(entry.timer);
              }
              saveDebounceTimers.current.clear();

              continuousPlayback.stop();
              speechController.stop();

              if (targetId) {
                if (isRemoteTTSEnabled()) {
                  getMainRemoteEngine().clearUserData(targetId);
                }
                void deleteUserStorage(targetId);
                removeStoredProfile(targetId);
                removeStoredVoicePreferences(targetId);
              }
              continuousPlayback.setActiveUserId(null);
              lastActiveUserIdRef.current = null;
              currentUserIdRef.current = null;

              skipNextProfileCacheRef.current = true;
              setStorageUser(null);
              setProfileStorageUser(null);
              setVoicePreferencesUser(null);
              setCurrentUserId(null);
              setDocuments([]);
              setActiveDocument(null);
              setAskTheBookDoc(null);
              setIsImportModalOpen(false);
              setIsPremiumModalOpen(false);
              setCurrentVoice(getDefaultVoice());
              setHasValidSession(false);
              setUserProfile(initialUserProfile);
              setCurrentScreen('login');
            }}
          />
        );
      default:
        return (
          <HomeScreen
            documents={documents}
            userProfile={userProfile}
            isLibraryLoading={isLibraryLoading}
            onSelectDocument={handleSelectDocument}
            onOpenAudio={handleOpenAudio}
            onOpenAskTheBook={handleOpenAskTheBook}
            onNavigate={setCurrentScreen}
            onOpenUpload={() => setIsImportModalOpen(true)}
            onToggleFavorite={handleToggleFavorite}
            onDeleteDocument={handleDeleteDocument}
          />
        );
    }
  };

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-slate-950 font-sans select-none flex items-center justify-center">
      {/* Mobile-first fixed viewport container */}
      <div className="w-full h-full max-w-md mx-auto relative overflow-hidden bg-white dark:bg-[#040612] shadow-2xl flex flex-col">
        {/* Storage Error Toast / Banner */}
        {storageErrorToast && (
          <div className="absolute top-4 left-4 right-4 z-50 p-3 rounded-2xl bg-rose-950/95 border border-rose-600 text-white shadow-2xl flex items-center justify-between gap-2 animate-fadeIn">
            <div className="flex items-center gap-2 text-xs">
              <AlertTriangle size={16} className="text-rose-400 shrink-0" />
              <span>{storageErrorToast}</span>
            </div>
            <button
              onClick={() => setStorageErrorToast(null)}
              className="p-1 rounded text-slate-400 hover:text-white cursor-pointer"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {renderCurrentScreen()}

        {/* Global Import Modal */}
        <ImportModal
          isOpen={isImportModalOpen}
          onClose={() => setIsImportModalOpen(false)}
          onImportDocument={handleImportDocument}
        />

        {/* Global Premium Modal */}
        {PREMIUM_ENABLED && (
          <PremiumModal
            isOpen={isPremiumModalOpen}
            onClose={() => setIsPremiumModalOpen(false)}
            userProfile={userProfile}
            onUpdateUserProfile={(updated) =>
              setUserProfile((prev) => ({ ...prev, ...updated }))
            }
          />
        )}

        {/* Global Ask the Book Conversational AI Modal */}
        {askTheBookDoc && (
          <AskTheBookModal
            isOpen={Boolean(askTheBookDoc)}
            onClose={() => setAskTheBookDoc(null)}
            document={askTheBookDoc}
            currentPage={askTheBookDoc.progressPage || 1}
            documentContext={getDocumentFullContext(askTheBookDoc)}
            userProfile={userProfile}
            onJumpToPage={(page) => {
              handleSelectDocument({ ...askTheBookDoc, progressPage: page });
              setAskTheBookDoc(null);
            }}
            onOpenPremium={PREMIUM_ENABLED ? () => setIsPremiumModalOpen(true) : undefined}
          />
        )}
      </div>
    </div>
  );
}
