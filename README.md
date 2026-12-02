# HolPdf

**Lis. Écoute. Avance.** — Lecteur et audiolivre de PDF intelligent avec extraction page par page, surlignage, recherche, ambiances sonores et assistant conversationnel *Ask the Book*.

## Variables d'environnement

Créez un fichier `.env` à partir de `.env.example` et renseignez les variables suivantes :

- `GEMINI_API_KEY` : Clé API Google Gemini utilisée côté serveur pour *Ask the Book*. La synthèse vocale HD Gemini reste désactivée tant que `GEMINI_TTS_ENABLED` n'est pas défini à "true".
- `APP_URL` : URL publique de l'application (autorisée par CORS en production).
- `SUPABASE_URL` : URL de votre projet Supabase (utilisée par le serveur et le client).
- `SUPABASE_ANON_KEY` : Clé publique anonyme Supabase (utilisée par le serveur et le client).
- `ASK_BOOK_DAILY_LIMIT` *(optionnel, défaut `5`)* : Nombre maximal de questions *Ask the Book* par jour et par utilisateur.
- `GEMINI_TTS_ENABLED` *(optionnel, défaut `false`)* : Active la route `/api/gemini/tts` lorsqu'elle vaut `true`.

## Déploiement sur Vercel

- **Variables d'environnement à définir** : `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` (et en option `ASK_BOOK_DAILY_LIMIT`).
- **Commande de build** : `npm run build:web`
- **Dossier de sortie** : `dist`
- **Fonctions serverless** : les routes `/api/*` (`api/health.ts`, `api/gemini/ask-book.ts`, `api/gemini/tts.ts`) sont exécutées comme des fonctions serverless Vercel configurées via `vercel.json`.

## Scripts

```bash
npm install
npm run dev        # Démarre le serveur Express + Vite sur le port 3000
npm run lint       # Vérification TypeScript (tsc --noEmit)
npm run build      # Compile le client et le serveur Express dans dist/
npm run build:web  # Compile uniquement le frontend statique dans dist/ (Vercel)
npm start          # Lance le serveur Express compilé en production
```
