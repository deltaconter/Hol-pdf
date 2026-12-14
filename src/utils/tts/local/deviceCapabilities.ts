import type {
  DeviceCapabilitiesReport,
  NeuralBackend,
  StorageEstimateInfo,
} from './localTypes';

type NavigatorWithDeviceInfo = Omit<Navigator, 'gpu'> & {
  deviceMemory?: number;
  gpu?: {
    requestAdapter?: () => Promise<unknown | null>;
  };
};

export function isWebAssemblySupported(): boolean {
  try {
    return (
      typeof WebAssembly === 'object' &&
      typeof WebAssembly.instantiate === 'function' &&
      typeof WebAssembly.compile === 'function'
    );
  } catch {
    return false;
  }
}

export function isWebGpuApiPresent(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as NavigatorWithDeviceInfo;
  return Boolean(nav.gpu && typeof nav.gpu.requestAdapter === 'function');
}

export function selectBackendFromCapabilities(
  caps: Pick<DeviceCapabilitiesReport, 'webAssembly' | 'webGpu' | 'webGpuAdapterAvailable'>,
  options?: { disableWebGpu?: boolean; preferWasm?: boolean }
): NeuralBackend {
  const webGpuUsable =
    !options?.disableWebGpu &&
    !options?.preferWasm &&
    caps.webGpu &&
    caps.webGpuAdapterAvailable !== false;

  if (webGpuUsable) {
    return 'webgpu';
  }
  if (caps.webAssembly) {
    return 'wasm';
  }
  return 'unavailable';
}

export async function readStorageEstimate(): Promise<StorageEstimateInfo> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.estimate !== 'function'
  ) {
    return {
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
    };
  }

  try {
    const est = await navigator.storage.estimate();
    const quotaBytes =
      typeof est?.quota === 'number' && Number.isFinite(est.quota) ? est.quota : null;
    const usageBytes =
      typeof est?.usage === 'number' && Number.isFinite(est.usage) ? est.usage : null;
    const availableBytes =
      quotaBytes !== null && usageBytes !== null ? Math.max(0, quotaBytes - usageBytes) : null;

    return {
      quotaBytes,
      usageBytes,
      availableBytes,
    };
  } catch {
    return {
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
    };
  }
}

export async function detectDeviceCapabilities(options?: {
  probeWebGpuAdapter?: boolean;
  disableWebGpu?: boolean;
}): Promise<DeviceCapabilitiesReport> {
  const nav =
    typeof navigator !== 'undefined' ? (navigator as NavigatorWithDeviceInfo) : undefined;

  const webAssembly = isWebAssemblySupported();
  const webGpu = isWebGpuApiPresent();
  let webGpuAdapterAvailable: boolean | null = null;

  if (webGpu && options?.probeWebGpuAdapter !== false) {
    try {
      const adapter = await nav?.gpu?.requestAdapter?.();
      webGpuAdapterAvailable = Boolean(adapter);
    } catch {
      webGpuAdapterAvailable = false;
    }
  } else if (!webGpu) {
    webGpuAdapterAvailable = false;
  }

  const webWorkers = typeof Worker !== 'undefined';
  const audioContext =
    typeof AudioContext !== 'undefined' ||
    typeof (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext !== 'undefined';
  const cacheStorage = typeof caches !== 'undefined';
  const indexedDB = typeof globalThis.indexedDB !== 'undefined';
  const crossOriginIsolated =
    typeof globalThis.crossOriginIsolated === 'boolean'
      ? globalThis.crossOriginIsolated
      : false;

  const deviceMemoryGb =
    typeof nav?.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory)
      ? nav.deviceMemory
      : null;

  const hardwareConcurrency =
    typeof nav?.hardwareConcurrency === 'number' && Number.isFinite(nav.hardwareConcurrency)
      ? nav.hardwareConcurrency
      : null;

  const storageEstimate = await readStorageEstimate();

  const recommendedBackend = selectBackendFromCapabilities(
    { webAssembly, webGpu, webGpuAdapterAvailable },
    { disableWebGpu: options?.disableWebGpu }
  );

  // Never reject a device simply because optional hardware APIs (e.g. deviceMemory) are absent
  const supportsAnyBackend = recommendedBackend !== 'unavailable' && audioContext;

  return {
    webAssembly,
    webGpu,
    webGpuAdapterAvailable,
    webWorkers,
    audioContext,
    cacheStorage,
    indexedDB,
    crossOriginIsolated,
    deviceMemoryGb,
    hardwareConcurrency,
    storageEstimate,
    recommendedBackend,
    supportsAnyBackend,
    checkedAtMs: Date.now(),
  };
}
