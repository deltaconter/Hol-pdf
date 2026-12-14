import { playbackDiagnostics } from '../tts/playbackDiagnostics';
import { getSmartVoiceCatalog } from './voiceCatalog';
import {
  getAllVoicePerformance,
  resetVoicePerformance,
} from './voicePerformance';
import { evaluateAdaptiveVoiceSuggestion } from './voiceRecommendation';
import { voiceComparator } from './voiceComparator';

export * from './voiceTypes';
export * from './voiceConfig';
export * from './voiceClassifier';
export * from './voicePreferences';
export * from './voicePerformance';
export * from './voiceCatalog';
export * from './voiceRanking';
export * from './voiceRecommendation';
export * from './voiceComparator';

export function registerSmartVoiceDiagnosticsHooks(): void {
  playbackDiagnostics.registerVoiceHooks({
    getVoicePerformance: () => getAllVoicePerformance(),
    getVoiceRecommendations: () => {
      const catalog = getSmartVoiceCatalog();
      const firstId = catalog[0]?.id || 'default';
      return evaluateAdaptiveVoiceSuggestion({
        currentVoiceId: firstId,
        catalog,
      });
    },
    getVoiceComparison: () => voiceComparator.getSnapshot(),
    resetVoicePerformance: () => {
      resetVoicePerformance();
    },
  });
}

registerSmartVoiceDiagnosticsHooks();
