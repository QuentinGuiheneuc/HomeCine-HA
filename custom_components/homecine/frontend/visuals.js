/**
 * Visuels du son en cours, repris de FrontHome (page EQ → Visualisation).
 *
 * Home Assistant relaie le flux Snapcast (panel.py, AudioView) ; ici on le découpe,
 * on le décode et on le dessine. Rien n'est joué.
 */

/** Noms des canaux, par nombre de canaux. */
const CANAUX = {
  1: "FC", 2: "FL FR", 3: "FL FR LFE", 4: "FL FR FC BC", 5: "FL FR FC BL BR", 6: "FL FR FC LFE BL BR",
  7: "FL FR FC LFE BC SL SR", 8: "FL FR FC LFE BL BR SL SR", 10: "FL FR FC LFE BL BR TFL TFR TBL TBR",
  12: "FL FR FC LFE BL BR SL SR TFL TFR TBL TBR",
  14: "FL FR FC LFE BL BR FLC FRC SL SR TFL TFR TBL TBR",
  16: "FL FR FC LFE BL BR FLC FRC SL SR TFL TFR TBL TBR TSL TSR",
  24: "FL FR FC LFE BL BR FLC FRC BC SL SR TC TFL TFC TFR TBL TBC TBR LFE2 TSL TSR BFC BFL BFR",
};
let noms = [];

// ── Analyse et dessin : code de FrontHome (eq/view.vue, spectre.ts, snapProtocol.ts) ──

const BANDES = 72; // points par ligne (fréquence, échelle log)
const RANGS = 28; // lignes d'historique par canal
const PAS_MS = 60; // une ligne d'historique toutes les 60 ms
const FENETRE = 2048; // derniers échantillons analysés par canal (~43 ms à 48 kHz)

/* Derniers échantillons par canal, spectre lissé courant, historique (rang 0 = le plus récent) */
let tampons = [];
let taux = 48000;
let courant = [];
let histo = [];

/** Accumule les échantillons : une fenêtre longue donne des graves détaillés. */
function surEchantillons(ch, rate) {
  taux = rate;
  if (tampons.length !== ch.length) {
    tampons = ch.map(() => new Float32Array(FENETRE));
    courant = ch.map(() => new Float32Array(BANDES));
    histo = ch.map(() => Array.from({ length: RANGS }, () => new Float32Array(BANDES)));
  }
  ch.forEach((x, c) => {
    const t = tampons[c];
    const n = Math.min(x.length, FENETRE);
    t.copyWithin(0, n);
    t.set(x.subarray(x.length - n), FENETRE - n);
  });
}

/** Spectre de chaque canal → nouvelle ligne d'historique, lissée en temps et en fréquence. */
function pousser() {
  histo.forEach((rows, c) => {
    const s = spectreLog(tampons[c], taux, BANDES);
    const cur = courant[c];
    // lissage symétrique dans le temps : des fils souples, pas des dents de scie
    for (let b = 0; b < BANDES; b++)
      cur[b] = cur[b] + (s[b] - cur[b]) * 0.35;
    const row = rows.pop();
    // lissage binomial 1-4-6-4-1 : des crêtes arrondies plutôt qu'en escalier
    const at = (b) => cur[Math.min(BANDES - 1, Math.max(0, b))];
    for (let b = 0; b < BANDES; b++) {
      row[b] = (at(b - 2) + 4 * at(b - 1) + 6 * at(b) + 4 * at(b + 1) + at(b + 2)) / 16;
    }
    rows.unshift(row);
  });
}

/** FFT radix-2 en place (n puissance de 2). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1)
      j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] = re[a] + tr;
        im[a] = im[a] + ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/**
 * `bandes` valeurs 0..1 entre `fMin` et `fMax` (échelle log) : fenêtre de Hann,
 * FFT complétée de zéros jusqu'à la puissance de 2 suivante (2048 au plus),
 * puis le maximum de chaque bande en dB, ramené de [plancherDb, plafondDb] à [0, 1].
 * Une sinusoïde d'amplitude A donne 20·log10(A) dBFS sur sa bande.
 */
function spectreLog(x, rate, bandes, { fMin = 40, fMax = 16000, plancherDb = -75, plafondDb = -15 } = {}) {
  const out = new Float32Array(bandes);
  const l = Math.min(x.length, 2048);
  if (l < 16 || rate <= 0)
    return out;
  const n = 2 ** Math.ceil(Math.log2(l));
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  const debut = x.length - l;
  for (let i = 0; i < l; i++)
    re[i] = x[debut + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (l - 1)));
  fft(re, im);
  const moitie = n >> 1;
  const norme = l / 4; // gain de la fenêtre de Hann (l/2) × 1/2 (spectre bilatéral)
  const haut = Math.min(fMax, rate / 2);
  for (let b = 0; b < bandes; b++) {
    const f0 = fMin * (haut / fMin) ** (b / bandes);
    const f1 = fMin * (haut / fMin) ** ((b + 1) / bandes);
    const k0 = Math.min(moitie - 1, Math.floor(f0 * n / rate));
    const k1 = Math.min(moitie, Math.max(k0 + 1, Math.ceil(f1 * n / rate)));
    let max = 0;
    for (let k = k0; k < k1; k++)
      max = Math.max(max, Math.hypot(re[k], im[k]) / norme);
    const db = max > 0 ? 20 * Math.log10(max) : plancherDb;
    out[b] = Math.min(1, Math.max(0, (db - plancherDb) / (plafondDb - plancherDb)));
  }
  return out;
}

/**
 * CodecHeader : `uint32` len + nom du codec, puis `uint32` len + charge utile.
 *
 * En `pcm`, cette charge utile est un en-tête WAV de 44 octets : on y lit
 * directement le nombre de canaux, ce qui donne les 8 canaux d'un 7.1 et pas
 * le stéréo par défaut. Pour les codecs compressés, le format réel n'est connu
 * qu'après décodage — d'où les valeurs à 0 laissées au décodeur.
 */
function parseCodecHeader(payload) {
  let off = 0;
  const codecLen = payload.getUint32(off, true);
  off += 4;
  const codec = new TextDecoder().decode(new Uint8Array(payload.buffer, payload.byteOffset + off, codecLen));
  off += codecLen;
  const headerLen = payload.getUint32(off, true);
  off += 4;
  const header = new Uint8Array(payload.buffer, payload.byteOffset + off, headerLen);
  if (codec === 'pcm' && headerLen >= 36) {
    const wav = new DataView(header.buffer, header.byteOffset, header.byteLength);
    return {
      codec,
      channels: wav.getUint16(22, true),
      sampleRate: wav.getUint32(24, true),
      bitsPerSample: wav.getUint16(34, true),
      header
    };
  }
  // FLAC : le bloc STREAMINFO suit « fLaC » (4 o) + l'en-tête de bloc (4 o).
  // Les champs sont alignés sur des bits, pas sur des octets : débit sur 20
  // bits, puis canaux sur 3 (codés -1) et profondeur sur 5 (idem). Le format
  // est ainsi connu sans décoder une seule trame.
  if (codec === 'flac' && headerLen >= 42) {
    const b = header;
    const o = 8;
    return {
      codec,
      sampleRate: (b[o + 10] << 12) | (b[o + 11] << 4) | (b[o + 12] >> 4),
      channels: ((b[o + 12] >> 1) & 0x07) + 1,
      bitsPerSample: (((b[o + 12] & 1) << 4) | (b[o + 13] >> 4)) + 1,
      header
    };
  }
  return { codec, channels: 0, sampleRate: 0, bitsPerSample: 0, header };
}
const xs = new Float32Array(RANGS * BANDES);
const ys = new Float32Array(RANGS * BANDES);
const POLICE = '11px ui-monospace, SFMono-Regular, Menlo, monospace';

/** Teinte de la photo : 0 = fond (vert, jaune) → 1 = devant (bleu, cyan). */
const teinte = (t) => (100 - t * 270 + 360) % 360;

/** Teinte du canal i sur n, à l'écran combiné : du cyan (premier) au vert (dernier). */
const teinteCanal = (i, n) => teinte(n > 1 ? 1 - i / (n - 1) : 1);
const nomCanal = (c) => noms[c] ?? `Ch ${c + 1}`;

/* Projection : b = bande, v = hauteur 0..1, z = 0 devant → 1 fond. Le devant déborde, le fond se resserre. */
const px = (W, b, z) => W / 2 + (b / (BANDES - 1) - 0.5) * W * 1.15 * (1 - 0.3 * z);
const py = (H, v, z) => H * (0.95 - 0.55 * z) - v * H * 0.45 * (1 - 0.35 * z);

/** Met le canvas à sa taille affichée, le noircit, et passe en mode additif. */
function preparer(cv) {
  const ctx = cv.getContext('2d');
  if (!ctx)
    return null;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth;
  const H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'lighter'; // les lignes qui se croisent s'illuminent
  ctx.lineWidth = 1;
  ctx.font = POLICE;
  return { ctx, W, H };
}

/** L'arc-en-ciel de la photo étalé le long du dégradé `g`. */
function arcEnCiel(g, alpha) {
  for (let s = 0; s <= 1; s += 0.25)
    g.addColorStop(s, `hsla(${teinte(1 - s)}, 95%, 60%, ${alpha})`);
  return g;
}

/** Nom lisible par-dessus le dessin : fond sombre sous le texte, hors du mode additif. */
function etiquette(ctx, texte, x, y, hue) {
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
  ctx.fillRect(x - 3, y - 10, ctx.measureText(texte).width + 6, 13);
  ctx.fillStyle = `hsl(${hue}, 95%, 65%)`;
  ctx.fillText(texte, x, y);
  ctx.globalCompositeOperation = 'lighter';
}

/** Noms des canaux en haut à gauche, chacun dans sa teinte (écran combiné) ; à la ligne au bord droit. */
function legende({ ctx, W }, chans) {
  let x = 8;
  let y = 16;
  chans.forEach((c, i) => {
    const w = ctx.measureText(nomCanal(c)).width;
    if (x > 8 && x + w > W - 8) {
      x = 8;
      y += 15;
    }
    etiquette(ctx, nomCanal(c), x, y, teinteCanal(i, chans.length));
    x += w + 10;
  });
}

/**
 * Le relief d'un canal entre les profondeurs z0 (le plus récent) et z1 : la
 * fréquence en largeur, son historique en profondeur. `hue(k)` colore la
 * tranche k (0 = devant, 1 = fond).
 */
function relief(ctx, W, H, rows, c, t, z0, z1, hue) {
  for (let h = 0; h < RANGS; h++) {
    const z = z0 + ((z1 - z0) * h) / (RANGS - 1);
    const row = rows[h];
    for (let b = 0; b < BANDES; b++) {
      // une houle discrète garde le relief vivant dans le silence
      const v = row[b] + 0.035 * (1 + Math.sin(b * 0.18 + t * 0.9 + c * 1.3 + h * 0.25));
      xs[h * BANDES + b] = px(W, b, z);
      ys[h * BANDES + b] = py(H, v, z);
    }
  }
  // du fond vers l'avant, tranche par tranche
  for (let h = RANGS - 2; h >= 0; h--) {
    const k = hue(h / (RANGS - 1));
    const a = h * BANDES;
    const n = a + BANDES;
    // fils dans la profondeur (fréquence fixe) : l'essentiel du motif
    ctx.strokeStyle = `hsla(${k}, 95%, 60%, 0.6)`;
    ctx.beginPath();
    for (let b = 0; b < BANDES; b++) {
      ctx.moveTo(xs[a + b], ys[a + b]);
      ctx.lineTo(xs[n + b], ys[n + b]);
    }
    ctx.stroke();
    // ligne en travers (instant fixe) : le maillage qui fait la moire
    ctx.strokeStyle = `hsla(${k}, 95%, 60%, 0.1)`;
    ctx.beginPath();
    ctx.moveTo(xs[a], ys[a]);
    for (let b = 1; b < BANDES; b++)
      ctx.lineTo(xs[a + b], ys[a + b]);
    ctx.stroke();
  }
}

/* ── Styles : chacun dessine les canaux `chans` sur un écran (un seul en multi-vue) ── */

/** Relief : l'historique du spectre qui file vers le fond, comme la photo. */
function styleRelief({ ctx, W, H }, chans, t) {
  const n = chans.length;
  if (n === 1) {
    relief(ctx, W, H, histo[chans[0]], chans[0], t, 0, 1, k => teinte(1 - k));
    return;
  }
  // un canal par couche de profondeur, du fond vers l'avant
  for (let i = n - 1; i >= 0; i--) {
    const c = chans[i];
    const z0 = (i / (n - 1)) * 0.75;
    const hue = teinteCanal(i, n);
    relief(ctx, W, H, histo[c], c, t, z0, z0 + 0.25, () => hue);
  }
  // noms après les couches, sinon celles de devant les recouvrent
  nomsCouches(ctx, H, chans, i => (i / (n - 1)) * 0.75);
}

/** Nom de chaque couche à sa profondeur z(i) ; en quinconce quand les couches sont plus serrées qu'une étiquette (13 px) : 24 canaux */
function nomsCouches(ctx, H, chans, z) {
  const n = chans.length;
  const ecart = py(H, 0, z(0)) - py(H, 0, z(1));
  const cols = Math.ceil(13 / ecart);
  const larg = Math.max(...chans.map(c => ctx.measureText(nomCanal(c)).width)) + 10;
  chans.forEach((c, i) => etiquette(ctx, nomCanal(c), 8 + (i % cols) * larg, py(H, 0, z(i)) - 4, teinteCanal(i, n)));
}

/** Barres : le spectre courant, une barre par bande ; les canaux se superposent en combiné. */
function styleBarres(p, chans) {
  const { ctx, W, H } = p;
  const n = chans.length;
  const w = W / BANDES;
  if (n === 1)
    ctx.fillStyle = arcEnCiel(ctx.createLinearGradient(0, 0, W, 0), 0.85);
  chans.forEach((c, i) => {
    if (n > 1)
      ctx.fillStyle = `hsla(${teinteCanal(i, n)}, 95%, 55%, 0.35)`;
    const row = histo[c][0];
    for (let b = 0; b < BANDES; b++) {
      const h = Math.max(2, row[b] * H * 0.85);
      ctx.fillRect(b * w + 1, H - h, Math.max(1, w - 2), h);
    }
  });
  if (n > 1)
    legende(p, chans);
}

/** Onde : les derniers échantillons ; un couloir par canal en combiné. */
function styleOnde({ ctx, W, H }, chans) {
  const n = chans.length;
  ctx.lineWidth = 1.5;
  chans.forEach((c, i) => {
    const x = tampons[c];
    if (!x)
      return;
    let crete = 0;
    for (const v of x)
      crete = Math.max(crete, Math.abs(v));
    // gain automatique : une musique douce reste lisible, le silence reste plat
    const amp = ((H / (2 * n)) * 0.9) / Math.max(crete, 0.05);
    const mid = (H * (i + 0.5)) / n;
    ctx.strokeStyle = n > 1
      ? `hsla(${teinteCanal(i, n)}, 95%, 60%, 0.9)`
      : arcEnCiel(ctx.createLinearGradient(0, 0, W, 0), 0.9);
    ctx.beginPath();
    ctx.moveTo(0, mid - x[0] * amp);
    for (let k = 4; k < x.length; k += 4)
      ctx.lineTo((k / (x.length - 1)) * W, mid - x[k] * amp);
    ctx.stroke();
    if (n > 1)
      nommer(ctx, c, i, n, (H * i) / n + 14);
  });
}

/** Cercle : le spectre en rayons autour d'un cercle qui tourne lentement ; un anneau par canal en combiné. */
function styleCercle(p, chans, t) {
  const { ctx, W, H } = p;
  const n = chans.length;
  const R = Math.min(W, H) * 0.46;
  ctx.lineWidth = 1.5;
  chans.forEach((c, i) => {
    const row = histo[c][0];
    const r0 = n > 1 ? R * (0.15 + (0.85 * i) / n) : R * 0.3;
    const long = n > 1 ? ((R * 0.85) / n) * 1.8 : R * 0.7;
    if (n > 1)
      ctx.strokeStyle = `hsla(${teinteCanal(i, n)}, 95%, 60%, 0.8)`;
    for (let b = 0; b < BANDES; b++) {
      if (n === 1)
        ctx.strokeStyle = `hsla(${teinte(1 - b / (BANDES - 1))}, 95%, 60%, 0.85)`;
      const r1 = r0 + Math.max(0.02, row[b]) * long;
      ctx.beginPath();
      // graves en haut, aigus en bas, en miroir gauche-droite
      for (const s of [1, -1]) {
        const a = t * 0.15 - Math.PI / 2 + s * ((b + 0.5) / BANDES) * Math.PI;
        ctx.moveTo(W / 2 + Math.cos(a) * r0, H / 2 + Math.sin(a) * r0);
        ctx.lineTo(W / 2 + Math.cos(a) * r1, H / 2 + Math.sin(a) * r1);
      }
      ctx.stroke();
    }
  });
  if (n > 1)
    legende(p, chans);
}

/** Nom du canal i sur n à gauche, à la hauteur y, dans sa teinte (couloirs de l'écran combiné). */
function nommer(ctx, c, i, n, y) {
  etiquette(ctx, nomCanal(c), 8, y, teinteCanal(i, n));
}

/** Courbes : le spectre courant en courbe lissée et remplie ; les canaux se superposent en combiné. */
function styleCourbes(p, chans) {
  const { ctx, W, H } = p;
  const n = chans.length;
  ctx.lineWidth = 2;
  chans.forEach((c, i) => {
    const row = histo[c][0];
    const x = (b) => (b / (BANDES - 1)) * W;
    const y = (b) => H * 0.95 - row[b] * H * 0.85;
    ctx.beginPath();
    ctx.moveTo(0, y(0));
    // passer par les milieux donne une courbe sans angles
    for (let b = 1; b < BANDES; b++)
      ctx.quadraticCurveTo(x(b - 1), y(b - 1), (x(b - 1) + x(b)) / 2, (y(b - 1) + y(b)) / 2);
    ctx.lineTo(W, y(BANDES - 1));
    const hue = teinteCanal(i, n);
    ctx.strokeStyle = n > 1 ? `hsla(${hue}, 95%, 60%, 0.9)` : arcEnCiel(ctx.createLinearGradient(0, 0, W, 0), 0.9);
    ctx.stroke();
    ctx.lineTo(W, H);
    ctx.lineTo(0, H);
    ctx.fillStyle = n > 1 ? `hsla(${hue}, 95%, 55%, 0.12)` : arcEnCiel(ctx.createLinearGradient(0, 0, W, 0), 0.25);
    ctx.fill();
  });
  if (n > 1)
    legende(p, chans);
}

/** Miroir : les graves au centre, les aigus vers les bords, en symétrie haut-bas et gauche-droite. */
function styleMiroir({ ctx, W, H }, chans) {
  const n = chans.length;
  const w = W / (2 * BANDES);
  chans.forEach((c, i) => {
    const row = histo[c][0];
    const mid = (H * (i + 0.5)) / n;
    const demi = (H / (2 * n)) * 0.92;
    ctx.fillStyle = n > 1
      ? `hsla(${teinteCanal(i, n)}, 95%, 55%, 0.85)`
      : arcEnCiel(ctx.createRadialGradient(W / 2, mid, 0, W / 2, mid, W / 2), 0.9);
    for (let b = 0; b < BANDES; b++) {
      const h = Math.max(1, row[b] * demi);
      for (const s of [1, -1])
        ctx.fillRect(W / 2 + s * (b + 0.5) * w - w * 0.4, mid - h, w * 0.8, 2 * h);
    }
    if (n > 1)
      nommer(ctx, c, i, n, (H * i) / n + 14);
  });
}

/** LED : une matrice de diodes vert → rouge, crête maintenue ~0,6 s ; un couloir par canal en combiné. */
function styleLed({ ctx, W, H }, chans) {
  const n = chans.length;
  const COLS = BANDES / 3;
  const LIGNES = n > 1 ? 10 : 16;
  const cw = W / COLS;
  const lh = H / n;
  const dh = lh / LIGNES;
  chans.forEach((c, i) => {
    const rows = histo[c];
    for (let col = 0; col < COLS; col++) {
      // une colonne regroupe 3 bandes ; la crête est le max des 10 dernières lignes d'historique
      let v = 0;
      let crete = 0;
      for (let b = col * 3; b < col * 3 + 3; b++) {
        v = Math.max(v, rows[0][b]);
        for (let h = 0; h < 10; h++)
          crete = Math.max(crete, rows[h][b]);
      }
      const allumees = Math.round(v * LIGNES);
      const pic = crete > 0.05 ? Math.min(LIGNES, Math.round(crete * LIGNES)) - 1 : -1;
      for (let l = 0; l < LIGNES; l++) {
        const on = l < allumees || l === pic;
        ctx.fillStyle = `hsl(${120 - (120 * l) / (LIGNES - 1)}, 90%, ${on ? 55 : 10}%)`;
        ctx.fillRect(col * cw + 1, (i + 1) * lh - (l + 1) * dh + 1, cw - 2, dh - 2);
      }
    }
    if (n > 1)
      nommer(ctx, c, i, n, i * lh + 14);
  });
}

/* Spectrogramme : palette de 256 couleurs (noir → violet → rose → ambre → blanc)
   et petite toile BANDES × RANGS étirée à l'écran, créées au premier dessin. */
let spectro = null;
function outilsSpectro() {
  if (spectro)
    return spectro;
  const off = document.createElement('canvas');
  off.width = 256;
  off.height = 1;
  const ctx = off.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 256, 0);
  const arrets = [[0, '#000'], [0.3, '#3b0764'], [0.55, '#db2777'], [0.8, '#f59e0b'], [1, '#fef9c3']];
  for (const [s, couleur] of arrets)
    g.addColorStop(s, couleur);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 1);
  const pal = ctx.getImageData(0, 0, 256, 1).data;
  // la même toile sert ensuite d'image au spectrogramme
  off.width = RANGS;
  off.height = BANDES;
  spectro = { pal, off };
  return spectro;
}

/** Spectrogramme : le temps défile vers la gauche, les graves en bas, l'intensité en couleur ; un couloir par canal en combiné. */
function styleSpectro({ ctx, W, H }, chans) {
  const { pal, off } = outilsSpectro();
  const octx = off.getContext('2d');
  const img = octx.createImageData(RANGS, BANDES);
  const n = chans.length;
  ctx.imageSmoothingEnabled = true;
  chans.forEach((c, i) => {
    const rows = histo[c];
    for (let h = 0; h < RANGS; h++) {
      for (let b = 0; b < BANDES; b++) {
        const v = Math.min(255, Math.round(rows[h][b] * 255)) * 4;
        const o = ((BANDES - 1 - b) * RANGS + (RANGS - 1 - h)) * 4;
        img.data[o] = pal[v];
        img.data[o + 1] = pal[v + 1];
        img.data[o + 2] = pal[v + 2];
        img.data[o + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    ctx.drawImage(off, 0, (H * i) / n, W, H / n);
    if (n > 1)
      nommer(ctx, c, i, n, (H * i) / n + 14);
  });
}

/* Spectrogramme 3D : image calculée en pixels (au plus 480 px de large), puis étirée à l'écran par
   drawImage. Le coût ne dépend ni de la taille de l'écran ni du nombre de rangées. */
let image3d = null;

/**
 * Spectrogramme 3D : l'historique en surface pleine, l'intensité en hauteur et dans la couleur du
 * spectrogramme, le temps qui file vers le fond ; une couche de profondeur par canal en combiné.
 * Rendu de l'avant vers le fond, colonne par colonne : on ne peint que ce qui dépasse déjà (haut[x]).
 */
function styleSpectro3d({ ctx, W, H }, chans) {
  const { pal } = outilsSpectro();
  const LW = Math.max(1, Math.min(480, Math.round(W)));
  const LH = Math.max(1, Math.round((LW * H) / W));
  if (image3d?.img.width !== LW || image3d.img.height !== LH) {
    const off = document.createElement('canvas');
    off.width = LW;
    off.height = LH;
    const img = new ImageData(LW, LH);
    image3d = { off, octx: off.getContext('2d'), img, noir: new Uint32Array(img.data.buffer), haut: new Int16Array(LW) };
  }
  const { off, octx, img, noir, haut } = image3d;
  const d = img.data;
  noir.fill(0xff000000); // noir opaque (octets R, G, B, A en petit-boutiste)
  haut.fill(Math.round(py(LH, 0, 0))); // le sol du devant : rien n'est peint dessous
  const n = chans.length;
  const etapes = Math.max(2, Math.round((0.55 * LH) / n)); // ~1 px de profondeur par étape
  for (let i = 0; i < n; i++) {
    const rows = histo[chans[i]];
    for (let s = 0; s <= etapes; s++) {
      const z = (i + s / etapes) / n;
      const hf = (s / etapes) * (RANGS - 1);
      const h0 = Math.floor(hf);
      const fh = hf - h0;
      const r0 = rows[h0];
      const r1 = rows[Math.min(RANGS - 1, h0 + 1)];
      const larg = LW * 1.15 * (1 - 0.3 * z); // inverse de px
      const sombre = 1 - 0.5 * z; // le fond s'assombrit : repère de profondeur
      for (let x = 0; x < LW; x++) {
        const bf = ((x + 0.5 - LW / 2) / larg + 0.5) * (BANDES - 1);
        if (bf < 0 || bf > BANDES - 1)
          continue;
        const b0 = Math.floor(bf);
        const b1 = Math.min(BANDES - 1, b0 + 1);
        const fb = bf - b0;
        const v0 = r0[b0] + (r0[b1] - r0[b0]) * fb;
        const v = v0 + (r1[b0] + (r1[b1] - r1[b0]) * fb - v0) * fh;
        const y = Math.max(0, Math.round(py(LH, v, z)));
        const bas = haut[x];
        if (y >= bas)
          continue;
        // première étape d'une couche : sa face avant, plus sombre ; ensuite la surface. Plancher à 15 % : le silence reste visible
        const face = s === 0;
        const o = Math.round((0.15 + (face ? 0 : 0.85 * v)) * 255) * 4;
        const k = face ? 0.7 : sombre;
        const R = pal[o] * k;
        const G = pal[o + 1] * k;
        const B = pal[o + 2] * k;
        for (let p = (y * LW + x) * 4; p < bas * LW * 4; p += LW * 4) {
          d[p] = R;
          d[p + 1] = G;
          d[p + 2] = B;
        }
        haut[x] = y;
      }
    }
  }
  octx.putImageData(img, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, 0, 0, W, H);
  if (n > 1)
    nomsCouches(ctx, H, chans, i => i / n);
}

/** Cascade : chaque instant en ligne lumineuse, du fond vers l'avant ; le noir sous chaque ligne cache celles de derrière. */
function styleCascade({ ctx, W, H }, chans) {
  const n = chans.length;
  // une ligne tous les ~3 px de profondeur (la profondeur couvre 0,55 H, partagée entre n couches)
  const pas = Math.max(1, Math.ceil((3 * n * (RANGS - 1)) / (0.55 * H)));
  ctx.globalCompositeOperation = 'source-over'; // le noir doit masquer, pas s'additionner
  ctx.lineWidth = 1.5;
  ctx.fillStyle = '#000';
  for (let i = n - 1; i >= 0; i--) {
    const rows = histo[chans[i]];
    for (let h = Math.floor((RANGS - 1) / pas) * pas; h >= 0; h -= pas) {
      const z = (i + h / (RANGS - 1)) / n;
      const row = rows[h];
      ctx.beginPath();
      ctx.moveTo(px(W, 0, z), py(H, 0, z));
      for (let b = 0; b < BANDES; b++)
        ctx.lineTo(px(W, b, z), py(H, row[b], z));
      ctx.lineTo(px(W, BANDES - 1, z), py(H, 0, z));
      ctx.fill();
      // le profil seul, sans les montants des bords
      ctx.beginPath();
      ctx.moveTo(px(W, 0, z), py(H, row[0], z));
      for (let b = 1; b < BANDES; b++)
        ctx.lineTo(px(W, b, z), py(H, row[b], z));
      ctx.strokeStyle = `hsla(${n > 1 ? teinteCanal(i, n) : teinte(1 - h / (RANGS - 1))}, 95%, 60%, ${1 - 0.6 * z})`;
      ctx.stroke();
    }
  }
  if (n > 1)
    nomsCouches(ctx, H, chans, i => i / n);
}

/** Phase : chaque échantillon contre celui d'un quart de période plus tard, des boucles qui dansent avec le timbre. */
function stylePhase(p, chans) {
  const { ctx, W, H } = p;
  const n = chans.length;
  const D = 24; // retard en échantillons : un quart de période vers 500 Hz à 48 kHz
  const R = Math.min(W, H) * 0.45;
  chans.forEach((c, i) => {
    const x = tampons[c];
    if (!x)
      return;
    let crete = 0;
    for (const v of x)
      crete = Math.max(crete, Math.abs(v));
    const k = R / Math.max(crete, 0.05);
    ctx.strokeStyle = n > 1
      ? `hsla(${teinteCanal(i, n)}, 95%, 60%, 0.5)`
      : arcEnCiel(ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, R), 0.7);
    ctx.beginPath();
    ctx.moveTo(W / 2 + x[0] * k, H / 2 - x[D] * k);
    for (let j = 2; j + D < x.length; j += 2)
      ctx.lineTo(W / 2 + x[j] * k, H / 2 - x[j + D] * k);
    ctx.stroke();
  });
  if (n > 1)
    legende(p, chans);
}

const STYLES = {
  relief: styleRelief,
  barres: styleBarres,
  courbes: styleCourbes,
  miroir: styleMiroir,
  led: styleLed,
  spectro: styleSpectro,
  spectro3d: styleSpectro3d,
  cascade: styleCascade,
  onde: styleOnde,
  phase: stylePhase,
  cercle: styleCercle
};

const STYLE_ITEMS = [
  { label: 'Relief', value: 'relief' },
  { label: 'Barres', value: 'barres' },
  { label: 'Courbes', value: 'courbes' },
  { label: 'Miroir', value: 'miroir' },
  { label: 'LED', value: 'led' },
  { label: 'Spectrogramme', value: 'spectro' },
  { label: 'Spectrogramme 3D', value: 'spectro3d' },
  { label: 'Cascade', value: 'cascade' },
  { label: 'Onde', value: 'onde' },
  { label: 'Phase', value: 'phase' },
  { label: 'Cercle', value: 'cercle' }
];

// ── Réception du son ───────────────────────────────────────────────────────

const ENTETE = 26; // octets devant chaque message Snapcast
const FLAC_UNE_SUR = 5; // décoder chaque trame FLAC (100/s) coûterait trop pour un dessin
const SILENCE_MS = 4000;
const REESSAI_MS = 3000;

/** PCM entrelacé → un Float32Array (-1..1) par canal. Snapcast range le 24 bits sur 4 octets. */
function pcmVersFloat(pcm, { channels, bitsPerSample }) {
  const Type = bitsPerSample > 16 ? Int32Array : Int16Array;
  const x = new Type(pcm.slice().buffer, 0, Math.floor(pcm.length / Type.BYTES_PER_ELEMENT));
  const max = 2 ** (bitsPerSample - 1);
  return Array.from({ length: channels }, (_, c) =>
    Float32Array.from({ length: Math.floor(x.length / channels) }, (_, f) => x[f * channels + c] / max));
}

/** Une écoute : reçoit les octets du flux, rend les échantillons à l'heure où on les entend. */
class Ecoute {
  constructor({ surFormat, surSon, surErreur }) {
    Object.assign(this, { surFormat, surSon, surErreur });
    this.reste = new Uint8Array(0);
    this.retard = 0;
    this.attente = new Set();
    this.vues = 0;
    this.echecs = 0;
  }

  /** Un paquet peut porter un bout de message, ou plusieurs. */
  octets(data) {
    let buf = new Uint8Array(data);
    if (this.reste.length) {
      const tout = new Uint8Array(this.reste.length + buf.length);
      tout.set(this.reste);
      tout.set(buf, this.reste.length);
      buf = tout;
    }
    let off = 0;
    while (buf.length - off >= ENTETE) {
      const vue = new DataView(buf.buffer, buf.byteOffset + off);
      const fin = off + ENTETE + vue.getUint32(22, true);
      if (fin > buf.length) break;
      this.message(vue.getUint16(0, true), buf.subarray(off + ENTETE, fin));
      off = fin;
    }
    this.reste = buf.slice(off);
  }

  message(type, corps) {
    const vue = new DataView(corps.buffer, corps.byteOffset, corps.length);
    if (type === 1) {
      const f = parseCodecHeader(vue);
      this.format = { ...f, header: f.header.slice() };
      if (!["pcm", "flac"].includes(f.codec)) this.surErreur(`Flux en « ${f.codec} » : seuls PCM et FLAC se dessinent`);
      else this.surFormat(this.format);
    } else if (type === 2 && this.format) {
      this.bloc(corps.subarray(12, 12 + vue.getUint32(8, true)));
    } else if (type === 3) {
      // Snapcast envoie le son en avance : dessiné à l'arrivée, il bougerait ~1 s trop tôt.
      const { bufferMs = 0, latency = 0 } = JSON.parse(new TextDecoder().decode(corps.subarray(4)));
      this.retard = Math.max(0, bufferMs - latency);
    }
  }

  bloc(octets) {
    if (this.format.codec === "pcm") {
      this.rendre(pcmVersFloat(octets, this.format), this.format.sampleRate);
      return;
    }
    if (this.format.codec !== "flac") return;
    this.vues += 1;
    if (this.decode || this.vues % FLAC_UNE_SUR) return;
    // Le navigateur ne décode qu'un fichier entier : l'en-tête du flux devant chaque trame.
    const { header } = this.format;
    const fichier = new Uint8Array(header.length + octets.length);
    fichier.set(header);
    fichier.set(octets, header.length);
    this.audio ??= new AudioContext();
    this.decode = true;
    this.audio.decodeAudioData(fichier.buffer).then((buf) => {
      this.echecs = 0;
      this.rendre(Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c)), buf.sampleRate);
    }).catch(() => {
      this.echecs += 1;
      if (this.echecs === 5) this.surErreur("Ce navigateur ne sait pas lire ce flux FLAC");
    }).finally(() => { this.decode = false; });
  }

  rendre(canaux, taux) {
    if (this.fini) return;
    const t = setTimeout(() => { this.attente.delete(t); this.surSon(canaux, taux); }, this.retard);
    this.attente.add(t);
  }

  fermer() {
    this.fini = true;
    this.attente.forEach(clearTimeout);
    this.audio?.close();
  }
}

// ── Page ───────────────────────────────────────────────────────────────────

const lire = (cle, permis, defaut) => {
  const v = localStorage.getItem(cle);
  return permis.includes(v) ? v : defaut;
};

/**
 * Remplit `box` et lance l'écoute. Rend de quoi arrêter, et suivre un autre lecteur.
 */
export function monter({ box, h, icon, ws, hass, playerId }) {
  let style = lire("homecine-visuel", Object.keys(STYLES), "relief");
  let mode = lire("homecine-visuel-mode", ["multi", "combine"], "multi");
  let zoom = null; // canal agrandi
  let flux = []; // [{ id, playing, players }]
  let choisi = null;
  let ecrans = []; // [canvas, canaux dessinés]
  let socket = null;
  let ecoute = null;
  let essai = 0; // numéro de la connexion en cours : les réponses d'une ancienne sont ignorées
  let relance;
  let dernierSon = 0;
  let dernierPas = 0;
  let raf = 0;

  const scene = h("div", { class: "scene" });
  const etat = h("div", { class: "scene-etat", role: "status" });
  const styles = h("div", { class: "chips", role: "group", "aria-label": "Style" });
  const modes = h("div", { class: "chips", role: "group", "aria-label": "Canaux" });
  const choix = h("select", {
    class: "flux", "aria-label": "Son à dessiner", onchange: () => { choisi = choix.value; connecter(); },
  });
  box.replaceChildren(styles, h("div", { class: "visuel-options" }, modes, choix),
    h("div", { class: "scene-cadre" }, scene, etat));

  const chip = (label, actif, onclick) =>
    h("button", { class: "chip", "aria-pressed": String(actif), onclick }, label);

  function boutons() {
    styles.replaceChildren(...STYLE_ITEMS.map(({ label, value }) => chip(label, value === style, () => {
      style = value;
      localStorage.setItem("homecine-visuel", value);
      boutons();
    })));
    modes.replaceChildren(...[["multi", "Par canal"], ["combine", "Combiné"]].map(([value, label]) =>
      chip(label, value === mode, () => {
        mode = value;
        zoom = null;
        localStorage.setItem("homecine-visuel-mode", value);
        boutons();
        disposer();
      })));
  }

  function dire(texte, action) {
    etat.replaceChildren(...(texte ? [h("p", {}, texte)] : []),
      ...(action ? [h("button", { class: "primary", onclick: action }, icon("mdi:refresh"), "Reprendre")] : []));
    etat.hidden = !texte;
  }

  /** Un écran par canal, ou un seul pour tous. */
  function disposer() {
    const tous = noms.map((_, c) => c);
    const seul = mode === "combine" || zoom !== null || tous.length === 1;
    const groupes = mode === "combine" ? [tous] : zoom !== null ? [[zoom]] : tous.map((c) => [c]);
    ecrans = tous.length ? groupes.map((canaux) => [h("canvas"), canaux]) : [];
    scene.className = `scene${seul ? " seul" : ""}`;
    scene.replaceChildren(...ecrans.map(([canvas, canaux]) => {
      if (mode === "combine" || tous.length === 1) return h("div", { class: "ecran" }, canvas);
      const nom = nomCanal(canaux[0]);
      return h("button", {
        class: "ecran",
        "aria-label": zoom === null ? `Agrandir ${nom}` : "Revenir à tous les canaux",
        onclick: () => { zoom = zoom === null ? canaux[0] : null; disposer(); },
      }, canvas, h("span", {}, nom));
    }));
  }

  function dessiner(now) {
    raf = requestAnimationFrame(dessiner);
    // Rien de neuf entre deux pas : redessiner retarderait la lecture du flux.
    if (now - dernierPas < PAS_MS) return;
    dernierPas = now;
    if (socket && dernierSon && Date.now() - dernierSon > SILENCE_MS) {
      dernierSon = 0;
      dire("Aucun son reçu : ce flux est-il en lecture ?");
    }
    if (!histo.length || histo.length !== noms.length) return;
    pousser();
    for (const [canvas, canaux] of ecrans) {
      const p = canvas.clientWidth && canvas.clientHeight ? preparer(canvas) : null;
      if (p) STYLES[style](p, canaux, now / 1000);
    }
  }

  function couper() {
    essai += 1;
    clearTimeout(relance);
    ecoute?.fermer();
    socket?.close();
    ecoute = socket = null;
  }

  async function connecter() {
    couper();
    const moi = essai;
    noms = [];
    tampons = courant = histo = [];
    disposer();
    if (!choisi) {
      dire("Aucun flux Snapcast dans HomeCine", charger);
      return;
    }
    dire("Connexion au son…");
    let url;
    try {
      // Un WebSocket ne peut pas porter de jeton : Home Assistant signe l'adresse.
      const { path } = await hass().callWS({
        type: "auth/sign_path", path: `/api/homecine/audio?stream=${encodeURIComponent(choisi)}` });
      url = new URL(hass().hassUrl(path), location.href);
    } catch (err) {
      if (moi === essai) dire(err.message || "Home Assistant ne répond pas", connecter);
      return;
    }
    if (moi !== essai) return;
    url.protocol = url.protocol.replace("http", "ws");
    socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    dernierSon = Date.now();
    let erreur = null;
    ecoute = new Ecoute({
      surFormat: ({ channels }) => {
        noms = CANAUX[channels]?.split(" ") || Array.from({ length: channels }, (_, i) => `Ch ${i + 1}`);
        if (zoom >= channels) zoom = null;
        disposer();
      },
      surSon: (canaux, taux) => {
        dernierSon = Date.now();
        if (!etat.hidden && !erreur) dire("");
        surEchantillons(canaux, taux);
      },
      surErreur: (texte) => { erreur = texte; dernierSon = 0; dire(texte); },
    });
    const cette = ecoute;
    socket.onmessage = ({ data }) => cette.octets(data);
    socket.onclose = ({ code, reason }) => {
      if (moi !== essai) return;
      couper();
      if (code === 4000) {
        // Se reconnecter tout seul couperait l'autre écran, qui ferait de même.
        dire("Le visuel est ouvert sur un autre écran", connecter);
        return;
      }
      dire(reason || "Le son s'est interrompu, nouvel essai…", connecter);
      relance = setTimeout(connecter, REESSAI_MS);
    };
  }

  /** Le flux du lecteur choisi, sinon celui qui joue. */
  function fluxPour(id) {
    return (flux.find((f) => f.players.includes(id)) || flux.find((f) => f.playing) || flux[0])?.id;
  }

  async function charger() {
    const moi = essai += 1;
    dire("Connexion au son…");
    try {
      flux = await ws("streams");
    } catch (err) {
      if (moi === essai) dire(err.message, charger);
      return;
    }
    if (moi !== essai) return;
    choix.replaceChildren(...flux.map((f) =>
      h("option", { value: f.id }, `${f.id}${f.playing ? " · en lecture" : ""}`)));
    choix.hidden = flux.length < 2;
    choisi = fluxPour(playerId);
    choix.value = choisi;
    connecter();
  }

  // Un onglet caché ne lit plus le flux : le serveur finirait par le couper.
  const visibilite = () => {
    if (document.hidden) couper();
    else charger();
  };

  boutons();
  document.addEventListener("visibilitychange", visibilite);
  raf = requestAnimationFrame(dessiner);
  charger();

  return {
    suivre(id) {
      playerId = id;
      const voulu = flux.find((f) => f.players.includes(id))?.id;
      if (!voulu || voulu === choisi) return;
      choisi = choix.value = voulu;
      connecter();
    },
    arreter() {
      document.removeEventListener("visibilitychange", visibilite);
      cancelAnimationFrame(raf);
      couper();
    },
  };
}
