import type {
  VoiceClassification,
  VoiceDeclaredHints,
  VoiceOriginLabel,
} from './voiceTypes';

export interface ClassifyVoiceInput {
  name: string;
  localService?: boolean | null;
  offlineVerified?: boolean;
}

export function extractDeclaredHints(name: string): VoiceDeclaredHints {
  const safeName = (name || '').trim();
  const isNaturalDeclared = /\b(natural|naturelle)\b/i.test(safeName);
  const isNeuralDeclared = /\bneural\b/i.test(safeName);
  const isPremiumDeclared = /\bpremium\b/i.test(safeName);
  const isEnhancedDeclared = /\b(enhanced|am[eé]lior[eé]e?)\b/i.test(safeName);
  const isOnlineDeclared = /\b(online|en\s+ligne)\b/i.test(safeName);

  let provider: VoiceDeclaredHints['provider'] = 'Other';
  if (/\bmicrosoft\b/i.test(safeName)) provider = 'Microsoft';
  else if (/\bgoogle\b/i.test(safeName)) provider = 'Google';
  else if (/\bapple\b/i.test(safeName)) provider = 'Apple';
  else if (/\b(system|syst[eè]me|default)\b/i.test(safeName)) provider = 'System';

  const rawHints: string[] = [];
  if (isNaturalDeclared) rawHints.push('Natural');
  if (isNeuralDeclared) rawHints.push('Neural');
  if (isPremiumDeclared) rawHints.push('Premium');
  if (isEnhancedDeclared) rawHints.push('Enhanced');
  if (isOnlineDeclared) rawHints.push('Online');
  if (provider !== 'Other') rawHints.push(provider);

  return {
    isNaturalDeclared,
    isNeuralDeclared,
    isPremiumDeclared,
    isEnhancedDeclared,
    isOnlineDeclared,
    provider,
    rawHints,
  };
}

/**
 * Separates declared name hints, measured performance, and real origin.
 * Never infers acoustic quality or technical speed from marketing keywords,
 * and never marks 'Hors connexion vérifié' solely from localService.
 */
export function classifyVoiceOrigin(
  localService?: boolean | null,
  offlineVerified = false
): {
  originLabel: VoiceOriginLabel;
  locality: 'local' | 'remote' | 'unknown';
  offlineVerified: boolean;
} {
  if (offlineVerified) {
    return {
      originLabel: 'Hors connexion vérifié',
      locality: localService === false ? 'remote' : 'local',
      offlineVerified: true,
    };
  }

  if (localService === true) {
    return {
      originLabel: 'Voix locale',
      locality: 'local',
      offlineVerified: false,
    };
  }

  if (localService === false) {
    return {
      originLabel: 'Voix en ligne',
      locality: 'remote',
      offlineVerified: false,
    };
  }

  return {
    originLabel: 'Origine inconnue',
    locality: 'unknown',
    offlineVerified: false,
  };
}

export function classifyVoice(input: ClassifyVoiceInput): VoiceClassification {
  const hints = extractDeclaredHints(input.name);
  const origin = classifyVoiceOrigin(input.localService, Boolean(input.offlineVerified));

  let declaredTone: VoiceClassification['declaredTone'] = 'Standard';
  if (
    hints.isNaturalDeclared ||
    hints.isNeuralDeclared ||
    hints.isPremiumDeclared ||
    hints.isEnhancedDeclared
  ) {
    declaredTone = 'Naturelle';
  } else if (hints.provider === 'Google' || origin.locality === 'remote') {
    declaredTone = 'Bonne';
  }

  return {
    hints,
    originLabel: origin.originLabel,
    locality: origin.locality,
    offlineVerified: origin.offlineVerified,
    declaredTone,
  };
}
