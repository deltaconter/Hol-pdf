# Guide de migration — Synthèse vocale distante HolPdf (Phase 4.3.1)

Ce guide explique comment exploiter, configurer, migrer et éventuellement supprimer le fournisseur temporaire Hugging Face sans modifier le lecteur PDF, le lecteur audio ni les composants graphiques.

---

## 1. Architecture des fichiers

### Fichiers indépendants du fournisseur (ne pas modifier lors d'un changement de Space)
- `src/utils/continuousPlayback.ts`
- `src/utils/reading/*` (Natural Reading)
- `src/utils/tts/engine.ts`
- `src/utils/tts/remote/RemoteEngine.ts`
- `src/utils/tts/remote/RemoteAudioPlayer.ts`
- `src/utils/tts/remote/RemoteAudioCache.ts`
- `src/utils/tts/remote/RemotePrefetchQueue.ts`
- `src/utils/tts/remote/RemoteDiagnostics.ts`
- `src/utils/tts/remote/RemoteErrorHandler.ts`
- `src/utils/tts/remote/RemoteConsent.ts`
- `src/utils/tts/remote/RemoteProviderConfig.ts`
- `src/utils/tts/remote/RemoteProviderRegistry.ts`
- `src/utils/tts/remote/voices/RemoteVoiceCatalog.ts`
- `src/utils/tts/remote/voices/RemoteVoiceMapper.ts`
- `src/utils/tts/remote/providers/RemoteTTSProvider.ts`
- `src/components/remote/RemoteConsentModal.tsx`
- `src/components/remote/RemoteVoicesSection.tsx`
- `src/screens/AudioPlayerScreen.tsx`, `src/screens/ReaderScreen.tsx`, `src/screens/VoiceSelectorScreen.tsx`

### Fichiers spécifiques au fournisseur temporaire Hugging Face / Gradio
- `src/utils/tts/remote/providers/huggingface/GradioKokoroProvider.ts`
- `src/utils/tts/remote/providers/huggingface/GradioConnectionManager.ts`
- `src/utils/tts/remote/providers/huggingface/GradioResponseParser.ts`

### Adaptateur REST futur (désactivé par défaut)
- `src/utils/tts/remote/providers/holpdf/HolpdfProvider.ts`

---

## 2. Fonctionnement du fournisseur temporaire

- **Provider ID** : `hf-public-kokoro`
- **Space ID** : `DroolingPanda/tts_gallery`
- **Endpoint** : `/tts_kokoro` (sélection stricte — aucun basculement vers un autre moteur TTS)
- **Client** : `@gradio/client` `2.9.0` chargé par **import dynamique** uniquement au moment de la première connexion autorisée (jamais au démarrage de l'application).
- **Authentification** : aucune clé ni jeton Hugging Face requis côté client.
- **Consentement** : tout changement de `providerId` ou de `spaceId` / URL invalide automatiquement le consentement utilisateur précédent.

---

## 3. Changer de Space public (même contrat Gradio)

Modifiez uniquement les variables d'environnement (`.env` / plateforme d'hébergement) :

```env
VITE_TTS_PROVIDER=hf-public-kokoro
VITE_HF_SPACE_ID=autre-proprietaire/autre-space
VITE_HF_KOKORO_ENDPOINT=/tts_kokoro
```

Redéployez le front-end. Aucun fichier TypeScript n'est à modifier.

---

## 4. Connecter votre futur Space personnel Hugging Face (compatible Gradio)

1. Déployez votre Space Gradio exposant un endpoint compatible Kokoro (ex. `/tts_kokoro`).
2. Configurez les variables d'environnement :

```env
VITE_TTS_PROVIDER=holpdf-hf-space
VITE_HOLPDF_SPACE_ID=votre-compte/holpdf-tts
VITE_HF_KOKORO_ENDPOINT=/tts_kokoro
```

3. Aucune modification de `RemoteEngine`, `ContinuousPlaybackEngine` ou des écrans n'est nécessaire.
4. Les consentements utilisateurs précédents (liés à `hf-public-kokoro` / `DroolingPanda/tts_gallery`) seront automatiquement invalidés et redemandés pour la nouvelle destination.

---

## 5. Remplacer Gradio par votre propre API REST

`HolpdfProvider.ts` est déjà implémenté et enregistré sous l'identifiant `holpdf-rest`. Il attend :
- `GET /health` -> HTTP 200
- `GET /voices` -> JSON tableau ou `{ voices: [...] }`
- `POST /tts` -> corps JSON `{ text, voiceId, language, speed, format }`, réponse binaire audio (`audio/wav`, `audio/mpeg`, etc.)

Pour l'activer :

```env
VITE_TTS_PROVIDER=holpdf-rest
VITE_HOLPDF_TTS_URL=https://tts.votre-domaine.com
```

> **Important** : tant que `VITE_HOLPDF_TTS_URL` est vide, `HolpdfProvider` reste strictement désactivé et ne renvoie aucune fausse réponse de succès.

---

## 6. Intégrer un tout nouveau fournisseur (autre protocole / moteur)

1. Créez un adaptateur dans `src/utils/tts/remote/providers/<nom>/<Nom>Provider.ts` implémentant `RemoteTTSProvider`.
2. Enregistrez-le dans `RemoteProviderRegistry.ts` (`this.register('<provider-id>', (cfg) => new <Nom>Provider(...))`).
3. Déclarez `VITE_TTS_PROVIDER=<provider-id>` dans votre configuration.
4. Exécutez `npm run test:remote` pour vérifier la compatibilité du contrat.

---

## 7. Ajouter une nouvelle voix

1. Ajoutez l'entrée dans `src/utils/tts/remote/voices/RemoteVoiceCatalog.ts` avec un identifiant HolPdf indépendant (`holpdf-<lang>-<prenom>`).
2. Associez son `providerVoiceId` technique uniquement si la voix existe réellement sur le serveur cible.
3. Ne créez jamais de voix fictive (par exemple, `holpdf-fr-thomas` doit rester `available: false` tant qu'une véritable voix masculine française compatible n'existe pas).

---

## 8. Modifier les paramètres de cache, d'anticipation et de délai d'attente

Dans `.env` (valeurs publiques validées automatiquement au démarrage) :

```env
VITE_TTS_PREFETCH_COUNT=1      # Entier de 0 à 3 (0 désactive l'anticipation)
VITE_TTS_CACHE_MAX_ITEMS=8     # Entier de 1 à 64 (cache mémoire LRU)
VITE_TTS_TIMEOUT_MS=120000     # Entier de 1000 à 300000 ms
```

---

## 9. Désactiver le fournisseur temporaire ou revenir en arrière

- **Désactiver la synthèse distante** :
  ```env
  VITE_REMOTE_TTS_ENABLED=false
  ```
- **Revenir à une configuration précédente** : rétablissez simplement les valeurs précédentes de `VITE_TTS_PROVIDER`, `VITE_HF_SPACE_ID` / `VITE_HOLPDF_SPACE_ID` et redéployez.

---

## 10. Supprimer définitivement le fournisseur public Hugging Face

Une fois votre propre fournisseur actif et validé :
1. Basculez `VITE_TTS_PROVIDER` vers `holpdf-hf-space`, `holpdf-rest` ou votre nouvel adaptateur.
2. Retirez l'enregistrement `hf-public-kokoro` dans `RemoteProviderRegistry.ts`.
3. Si aucun fournisseur Gradio n'est plus utilisé, supprimez `src/utils/tts/remote/providers/huggingface/` et désinstallez `@gradio/client`.
4. Mettez à jour `.env.example` et relancez `npm run test:remote`, `npm run lint`, `npm run build` et `npm run build:web`.
