# Architecture modulaire de synthèse vocale distante — HolPdf (Phase 4.3.1)

## 1. Principes directeurs

L'architecture TTS distante sépare strictement :
- **La lecture et l'interface utilisateur** (`ReaderScreen`, `AudioPlayerScreen`, `VoiceSelectorScreen`, `ContinuousPlaybackEngine`) ;
- **Le contrat universel des moteurs** (`TTSEngine`) ;
- **L'orchestration distante indépendante du fournisseur** (`RemoteEngine`, `RemoteProviderRegistry`, `RemoteAudioCache`, `RemotePrefetchQueue`, `RemoteAudioPlayer`, `RemoteDiagnostics`, `RemoteConsent`) ;
- **Les adaptateurs spécifiques à chaque fournisseur** (`GradioKokoroProvider`, `HolpdfProvider`, ou tout futur fournisseur compatible `RemoteTTSProvider`).

Aucun composant graphique ne manipule de réponse Gradio et ne contient d'URL Hugging Face.

## 2. Schéma Mermaid de l'architecture

```mermaid
flowchart TB
  subgraph UI["Interface HolPdf (indépendante du fournisseur)"]
    Reader["ReaderScreen"]
    Audio["AudioPlayerScreen"]
    Voices["VoiceSelectorScreen + RemoteVoicesSection"]
    ConsentModal["RemoteConsentModal"]
  end

  subgraph Playback["Contrôle de lecture existant"]
    CPE["ContinuousPlaybackEngine"]
    Reading["Natural Reading (planParagraphForReading)"]
    EngineIface["TTSEngine (engine.ts)"]
  end

  subgraph RemoteCore["src/utils/tts/remote/ (indépendant du fournisseur)"]
    RemoteEngine["RemoteEngine"]
    Consent["RemoteConsent (user + doc + provider)"]
    Cache["RemoteAudioCache (LRU mémoire, clé hashée)"]
    Prefetch["RemotePrefetchQueue (concurrence 1)"]
    Player["RemoteAudioPlayer (pause/reprise/vitesse)"]
    Diag["RemoteDiagnostics (JSON anonymisé)"]
    Config["RemoteProviderConfig (env + validation)"]
    Registry["RemoteProviderRegistry (verrouillage de session)"]
    Catalog["RemoteVoiceCatalog + RemoteVoiceMapper"]
    Errors["RemoteErrorHandler"]
  end

  subgraph Providers["Adaptateurs fournisseurs (RemoteTTSProvider)"]
    Iface["«interface» RemoteTTSProvider"]
    Gradio["GradioKokoroProvider\n(HF public temporaire & Space personnel)"]
    Conn["GradioConnectionManager\n(import dynamique @gradio/client)"]
    Parser["GradioResponseParser\n(validation endpoint & WAV/MP3/OGG)"]
    Rest["HolpdfProvider\n(future API REST /health /voices /tts)"]
  end

  Reader --> CPE
  Audio --> CPE
  Voices --> Catalog
  Audio --> ConsentModal
  Reader --> ConsentModal
  CPE --> Reading
  CPE --> EngineIface
  EngineIface <|.. RemoteEngine

  RemoteEngine --> Consent
  RemoteEngine --> Cache
  RemoteEngine --> Prefetch
  RemoteEngine --> Player
  RemoteEngine --> Diag
  RemoteEngine --> Registry
  RemoteEngine --> Errors

  Registry --> Config
  Registry --> Iface
  Iface <|.. Gradio
  Iface <|.. Rest
  Gradio --> Conn
  Gradio --> Parser
  Gradio --> Catalog
```

## 3. Flux de lecture et protection des données

1. L'utilisateur lance la lecture depuis `ReaderScreen` ou `AudioPlayerScreen`.
2. `ContinuousPlaybackEngine` prépare le paragraphe via `planParagraphForReading` (Natural Reading) et appelle `RemoteEngine.play(...)`.
3. `RemoteEngine` vérifie **avant toute connexion réseau** :
   - la validité de la configuration (`RemoteProviderConfig`),
   - l'autorisation explicite de l'utilisateur pour ce `(userId, documentId, providerId, providerTarget)` via `RemoteConsent`.
4. Si le consentement est absent, `RemoteEngine` retourne immédiatement `consent-required` sans aucune requête réseau ni anticipation. `RemoteConsentModal` s'affiche.
5. Une fois autorisé, `RemoteEngine` vérifie `RemoteAudioCache` (clé hashée sans texte intégral), sinon soumet la synthèse via `RemotePrefetchQueue` (concurrence maximale : `1`).
6. Dès que la lecture démarre, un seul extrait suivant est préchargé (si non en pause).
7. Les changements de vitesse et la pause/reprise sont traités localement dans `RemoteAudioPlayer` sans régénération inutile.
8. En cas d'erreur, la progression est conservée, aucun paragraphe n'est sauté et aucun basculement automatique vers Web Speech ou vers un modèle local ne se produit.

## 4. Isolation des diagnostics et du cache

- **Cache mémoire LRU** : borné à `8` extraits par défaut (`VITE_TTS_CACHE_MAX_ITEMS`) et `24 Mo`, isolé par `userId` et `documentId`, nettoyé à la déconnexion, à la suppression de compte ou à la suppression du document. Une interface `RemoteAudioCacheBackend` est prête pour un futur backend IndexedDB (inactif par défaut en Phase 4.3.1).
- **Diagnostics anonymisés** (`Holpdf_Remote_TTS_Diagnostic.json`) : enregistre uniquement des métriques techniques par fournisseur et par voix (aucun texte PDF, aucun nom de document, aucun e-mail, aucun secret).
