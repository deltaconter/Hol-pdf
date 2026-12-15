import React from 'react';
import { Cpu, HardDrive, RefreshCw } from 'lucide-react';
import { formatBytesHuman } from '../../utils/tts/local/modelManifest';
import type { DeviceCapabilitiesReport, NeuralBackend } from '../../utils/tts/local/localTypes';

interface DeviceCompatibilityCardProps {
  capabilities: DeviceCapabilitiesReport | null;
  activeBackend: NeuralBackend | null;
  isChecking: boolean;
  onRefresh: () => void;
}

function getBackendBadge(
  capabilities: DeviceCapabilitiesReport | null,
  activeBackend: NeuralBackend | null
): { label: string; toneClass: string } {
  const effective = activeBackend ?? capabilities?.recommendedBackend ?? 'unavailable';
  if (effective === 'webgpu') {
    return {
      label: 'WebGPU disponible',
      toneClass: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
    };
  }
  if (effective === 'wasm') {
    return {
      label: 'WebAssembly local',
      toneClass: 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200',
    };
  }
  return {
    label: 'Non compatible',
    toneClass: 'bg-rose-500/15 border-rose-500/40 text-rose-200',
  };
}

export const DeviceCompatibilityCard: React.FC<DeviceCompatibilityCardProps> = ({
  capabilities,
  activeBackend,
  isChecking,
  onRefresh,
}) => {
  const badge = getBackendBadge(capabilities, activeBackend);
  const availableBytes = capabilities?.storageEstimate?.availableBytes ?? null;

  return (
    <div className="p-3 rounded-xl bg-[#090e1f]/90 border border-slate-800/80 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Cpu size={14} className="text-slate-300 shrink-0" />
          <span className="text-xs font-semibold text-slate-100 leading-snug break-words">
            Compatibilité de l&apos;appareil
          </span>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <span
            className={`px-2 py-0.5 rounded-lg border text-[11px] font-semibold leading-tight break-words ${badge.toneClass}`}
          >
            {badge.label}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isChecking}
            aria-label="Actualiser la compatibilité"
            className="min-w-[44px] min-h-[44px] p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer flex items-center justify-center disabled:opacity-50"
          >
            <RefreshCw size={14} className={isChecking ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {capabilities ? (
        <div className="grid grid-cols-1 min-[380px]:grid-cols-2 gap-1.5 text-[11px] text-slate-300">
          <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800/70">
            <span className="text-slate-400 block text-[10px]">Moteur WASM / Workers</span>
            <span className="font-medium text-slate-100 break-words">
              {capabilities.webAssembly && capabilities.webWorkers ? 'Pris en charge' : 'Indisponible'}
            </span>
          </div>

          <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800/70">
            <span className="text-slate-400 block text-[10px]">Accélération WebGPU</span>
            <span className="font-medium text-slate-100 break-words">
              {capabilities.webGpu && capabilities.webGpuAdapterAvailable !== false
                ? 'Adaptateur prêt'
                : capabilities.webGpu
                ? 'API sans adaptateur'
                : 'Non détectée'}
            </span>
          </div>

          <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800/70">
            <span className="text-slate-400 block text-[10px]">Audio &amp; Cache local</span>
            <span className="font-medium text-slate-100 break-words">
              {capabilities.audioContext && capabilities.cacheStorage
                ? 'AudioContext + Cache prêts'
                : capabilities.audioContext
                ? 'AudioContext prêt (Cache absent)'
                : 'Indisponible'}
            </span>
          </div>

          <div className="px-2.5 py-2 rounded-lg bg-slate-900/70 border border-slate-800/70">
            <span className="text-slate-400 text-[10px] flex items-center gap-1">
              <HardDrive size={10} />
              <span>Stockage estimé</span>
            </span>
            <span className="font-medium text-slate-100 break-words">
              {availableBytes !== null ? `${formatBytesHuman(availableBytes)} libres` : 'Non communiqué'}
            </span>
          </div>

          {(capabilities.deviceMemoryGb !== null || capabilities.hardwareConcurrency !== null) && (
            <div className="min-[380px]:col-span-2 px-2.5 py-1.5 rounded-lg bg-slate-900/50 border border-slate-800/60 text-[11px] text-slate-300 flex flex-wrap gap-x-3 gap-y-1">
              {capabilities.deviceMemoryGb !== null && (
                <span>Mémoire estimée : ~{capabilities.deviceMemoryGb} Go</span>
              )}
              {capabilities.hardwareConcurrency !== null && (
                <span>Cœurs logiques : {capabilities.hardwareConcurrency}</span>
              )}
              <span className="break-words">
                Threads WASM : {capabilities.crossOriginIsolated ? 'Multi-thread autorisé' : 'Mode standard (1 thread)'}
              </span>
            </div>
          )}
        </div>
      ) : (
        <p className="text-[11px] text-slate-400">Analyse des capacités locales en cours…</p>
      )}
    </div>
  );
};
