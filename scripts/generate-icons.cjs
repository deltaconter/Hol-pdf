// Génère les icônes HolPdf (PWA, iOS, favicon) à partir de l'emblème de l'écran de démarrage.
// Usage : npm run icons   (réécrit les fichiers dans public/)
const fs = require('fs');
const path = require('path');

let sharp;
try {
  sharp = require('sharp');
} catch (e) {
  console.warn('[icons] sharp indisponible : icônes existantes conservées.');
  process.exit(0);
}

const OUT = path.join(__dirname, '..', 'public');

// Emblème (viewBox 88x108). Les lettres "PDF" sont des tracés : aucune police requise.
const emblem = `
  <path d="M6 10C6 5.58172 9.58172 2 14 2H58L82 26V98C82 102.418 78.4183 106 74 106H14C9.58172 106 6 102.418 6 98V10Z" fill="#0F172A" stroke="#334155" stroke-width="2.5"/>
  <path d="M58 2V22C58 24.2091 59.7909 26 62 26H82L58 2Z" fill="#1E293B" stroke="#334155" stroke-width="2"/>
  <rect x="18" y="34" width="30" height="3.5" rx="1.75" fill="#475569"/>
  <rect x="18" y="44" width="52" height="3.5" rx="1.75" fill="#334155"/>
  <rect x="18" y="54" width="46" height="3.5" rx="1.75" fill="#334155"/>
  <rect x="13" y="67" width="62" height="27" rx="6" fill="#DC2626"/>
  <g fill="none" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
    <path d="M31 84V76H34.2A2.6 2.6 0 0 1 34.2 81.2H31"/>
    <path d="M41.4 76V84H43.4A4 4 0 0 0 47.4 80A4 4 0 0 0 43.4 76Z"/>
    <path d="M52 84V76H57.4M52 80H56"/>
  </g>`;

// heightRatio : part de la hauteur de l'icône occupée par l'emblème ; rounded : coins arrondis
function buildSvg(size, heightRatio, rounded) {
  const s = (heightRatio * size) / 108;
  const tx = size / 2 - 44 * s;
  const ty = size / 2 - 54 * s;
  const rx = rounded ? Math.round(size * 0.22) : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs><radialGradient id="g" cx="50%" cy="50%" r="50%">
    <stop offset="0" stop-color="#DC2626" stop-opacity="0.30"/><stop offset="1" stop-color="#DC2626" stop-opacity="0"/>
  </radialGradient></defs>
  <rect width="${size}" height="${size}" rx="${rx}" fill="#040612"/>
  <circle cx="${size / 2}" cy="${size / 2}" r="${size * 0.44}" fill="url(#g)"/>
  <g transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${s.toFixed(4)})">${emblem}</g>
</svg>`;
}

const render = (svg, size) =>
  sharp(Buffer.from(svg), { density: 384 }).resize(size, size).png().toBuffer();

// favicon.ico : conteneur ICO avec des images PNG intégrées
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, data } of images) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const write = (name, buf) => fs.writeFileSync(path.join(OUT, name), buf);

  const any = buildSvg(512, 0.78, false);
  write('icon.svg', buildSvg(512, 0.78, true));
  write('pwa-512x512.png', await render(any, 512));
  write('pwa-192x192.png', await render(buildSvg(192, 0.78, false), 192));
  write('pwa-maskable-512x512.png', await render(buildSvg(512, 0.58, false), 512));
  // iOS : image opaque, sans transparence (iOS arrondit lui-même les coins)
  const apple = await sharp(Buffer.from(buildSvg(180, 0.78, false)), { density: 384 })
    .resize(180, 180)
    .flatten({ background: '#040612' })
    .png()
    .toBuffer();
  write('apple-touch-icon.png', apple);

  const rounded = buildSvg(512, 0.80, true);
  const ico = [];
  for (const size of [16, 32, 48]) ico.push({ size, data: await render(rounded, size) });
  write('favicon.ico', buildIco(ico));

  console.log('[icons] icônes HolPdf générées dans public/');
})().catch((err) => {
  console.warn('[icons] échec de la génération, icônes existantes conservées :', err.message);
  process.exit(0);
});
