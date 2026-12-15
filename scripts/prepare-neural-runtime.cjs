// Prépare et vérifie l'intégrité (taille + SHA-256 + version) des 6 ressources runtime
// nécessaires pour Holpdf Neural Voice dans un répertoire statique versionné.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXPECTED_ORT_VERSION = '1.31.1';
const EXPECTED_UCCHARAN_VERSION = '1.2.2';
const VERSIONED_SUBDIR = `ort-${EXPECTED_ORT_VERSION}-ucc-${EXPECTED_UCCHARAN_VERSION}`;

const PUBLIC_ROOT = path.join(ROOT, 'public', 'neural-runtime');
const PUBLIC_OUT = path.join(PUBLIC_ROOT, VERSIONED_SUBDIR);
const DIST_OUT = path.join(ROOT, 'dist', 'neural-runtime', VERSIONED_SUBDIR);

const REQUIRED_ASSETS = [
  {
    id: 'uccharan-wasm',
    src: path.join(ROOT, 'node_modules', 'uccharan', 'dist', 'uccharan_wasm_bg.wasm'),
    dest: 'uccharan_wasm_bg.wasm',
    expectedBytes: 2838956,
    expectedSha256: '7b4f782e3b2c82c9ea6cd65f5d1fa89c6b72aa21120f64b7eada644aebf2e220',
  },
  {
    id: 'uccharan-fr-pack',
    src: path.join(ROOT, 'node_modules', 'uccharan', 'data', 'fr.ucd'),
    dest: 'fr.ucd',
    expectedBytes: 181277,
    expectedSha256: 'f09e6d36ebf29950099d3df4b4587ce9409b68f52085d700b6418ba11ca2dec9',
  },
  {
    id: 'ort-wasm-simd',
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm'),
    dest: 'ort-wasm-simd-threaded.wasm',
    expectedBytes: 14848852,
    expectedSha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
  },
  {
    id: 'ort-wasm-glue',
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.mjs'),
    dest: 'ort-wasm-simd-threaded.mjs',
    expectedBytes: 24738,
    expectedSha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
  },
  {
    id: 'ort-webgpu-wasm',
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.asyncify.wasm'),
    dest: 'ort-wasm-simd-threaded.asyncify.wasm',
    expectedBytes: 28747738,
    expectedSha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
  },
  {
    id: 'ort-webgpu-glue',
    src: path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.asyncify.mjs'),
    dest: 'ort-wasm-simd-threaded.asyncify.mjs',
    expectedBytes: 53457,
    expectedSha256: '59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302',
  },
];

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    bytes: buf.byteLength,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

function readPackageVersion(pkgName) {
  const pkgJsonPath = path.join(ROOT, 'node_modules', pkgName, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(`Dépendance requise introuvable : ${pkgJsonPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  return parsed.version;
}

function verifyInstalledVersions() {
  const ortVersion = readPackageVersion('onnxruntime-web');
  const uccharanVersion = readPackageVersion('uccharan');

  if (ortVersion !== EXPECTED_ORT_VERSION) {
    throw new Error(
      `Version incompatible de onnxruntime-web : attendue ${EXPECTED_ORT_VERSION}, installée ${ortVersion}`
    );
  }
  if (uccharanVersion !== EXPECTED_UCCHARAN_VERSION) {
    throw new Error(
      `Version incompatible de uccharan : attendue ${EXPECTED_UCCHARAN_VERSION}, installée ${uccharanVersion}`
    );
  }
}

function verifyFileAgainstManifest(filePath, asset, contextLabel) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[neural-runtime:${contextLabel}] Ressource obligatoire absente : ${filePath}`);
  }
  const actual = sha256File(filePath);
  if (actual.bytes !== asset.expectedBytes) {
    throw new Error(
      `[neural-runtime:${contextLabel}] Taille invalide pour ${asset.dest} : attendu ${asset.expectedBytes} o, reçu ${actual.bytes} o`
    );
  }
  if (actual.sha256 !== asset.expectedSha256) {
    throw new Error(
      `[neural-runtime:${contextLabel}] Empreinte SHA-256 invalide pour ${asset.dest} : attendu ${asset.expectedSha256}, reçu ${actual.sha256}`
    );
  }
  return actual;
}

function cleanLegacyUnversionedFiles() {
  if (!fs.existsSync(PUBLIC_ROOT)) return;
  for (const entry of fs.readdirSync(PUBLIC_ROOT, { withFileTypes: true })) {
    if (entry.isFile()) {
      fs.unlinkSync(path.join(PUBLIC_ROOT, entry.name));
    }
  }
}

function preparePublicRuntime() {
  verifyInstalledVersions();
  cleanLegacyUnversionedFiles();
  fs.mkdirSync(PUBLIC_OUT, { recursive: true });

  for (const asset of REQUIRED_ASSETS) {
    verifyFileAgainstManifest(asset.src, asset, 'node_modules');
    const target = path.join(PUBLIC_OUT, asset.dest);
    fs.copyFileSync(asset.src, target);
    verifyFileAgainstManifest(target, asset, 'public');
  }

  console.log(
    `[neural-runtime] ${REQUIRED_ASSETS.length}/${REQUIRED_ASSETS.length} ressources validées (SHA-256 + taille) dans public/neural-runtime/${VERSIONED_SUBDIR}/`
  );
}

function verifyDistRuntime() {
  verifyInstalledVersions();
  for (const asset of REQUIRED_ASSETS) {
    const publicTarget = path.join(PUBLIC_OUT, asset.dest);
    const distTarget = path.join(DIST_OUT, asset.dest);
    const pubInfo = verifyFileAgainstManifest(publicTarget, asset, 'public');
    const distInfo = verifyFileAgainstManifest(distTarget, asset, 'dist');
    if (pubInfo.sha256 !== distInfo.sha256 || pubInfo.bytes !== distInfo.bytes) {
      throw new Error(
        `[neural-runtime:dist] Divergence détectée entre public et dist pour ${asset.dest}`
      );
    }
  }
  console.log(
    `[neural-runtime] Vérification post-build réussie : ${REQUIRED_ASSETS.length}/${REQUIRED_ASSETS.length} ressources identiques dans dist/neural-runtime/${VERSIONED_SUBDIR}/`
  );
}

try {
  if (process.argv.includes('--verify-dist')) {
    verifyDistRuntime();
  } else {
    preparePublicRuntime();
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
