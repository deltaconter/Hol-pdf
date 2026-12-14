// Copie les ressources runtime WASM/phonétiseur nécessaires pour Holpdf Neural Voice
// dans public/neural-runtime/ sans les inclure dans le bundle JS principal ni dans le précache PWA.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'neural-runtime');

const ASSETS = [
  {
    src: path.join(ROOT, 'node_modules', 'uccharan', 'dist', 'uccharan_wasm_bg.wasm'),
    dest: 'uccharan_wasm_bg.wasm',
  },
  {
    src: path.join(ROOT, 'node_modules', 'uccharan', 'data', 'fr.ucd'),
    dest: 'fr.ucd',
  },
  {
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm'),
    dest: 'ort-wasm-simd-threaded.wasm',
  },
  {
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.mjs'),
    dest: 'ort-wasm-simd-threaded.mjs',
  },
  {
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.asyncify.wasm'),
    dest: 'ort-wasm-simd-threaded.asyncify.wasm',
  },
  {
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.asyncify.mjs'),
    dest: 'ort-wasm-simd-threaded.asyncify.mjs',
  },
];

fs.mkdirSync(OUT, { recursive: true });

let copiedCount = 0;
for (const asset of ASSETS) {
  if (!fs.existsSync(asset.src)) {
    console.warn(`[neural-runtime] ressource introuvable : ${asset.src}`);
    continue;
  }
  const target = path.join(OUT, asset.dest);
  fs.copyFileSync(asset.src, target);
  copiedCount += 1;
}

console.log(`[neural-runtime] ${copiedCount}/${ASSETS.length} ressources préparées dans public/neural-runtime/`);
