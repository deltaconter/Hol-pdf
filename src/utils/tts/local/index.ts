export * from './localTypes';
export * from './localConfig';
export * from './modelManifest';
export * from './deviceCapabilities';
export * from './localDiagnostics';
export * from './modelManager';
export * from './localAudioPlayer';
export * from './kokoroRuntime';
export * from './localBenchmark';
export * from './LocalEngine';

import { registerNeuralDiagnosticsHooks } from './localDiagnostics';

// Expose globalThis.__HOLPDF_NEURAL_DIAGNOSTICS__ without loading Worker or model weights
registerNeuralDiagnosticsHooks();
