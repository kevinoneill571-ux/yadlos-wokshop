// Key, scale and tempo (BPM) estimates for the "Grab a section" panel.
//
// Works on the low-rate copy of the record we already keep for the waveform (3,000
// samples a second), so nothing extra is downloaded. That still holds every note up
// to about F6 (1,400 Hz), which is plenty to tell the key, and the drums' thump for tempo.
//
// These are estimates, like the key/BPM readouts in DJ software: usually right on
// clear, steady music; less sure on solo, free-time or noisy old recordings.

(function (root) {
  const NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

  // In-place radix-2 FFT on real/imag arrays (length a power of two).
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }
  const hann = (n) => { const w = new Float32Array(n); for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)); return w; };

  // Magnitude spectra of overlapping frames. Calls each(frameIndex, mags).
  function frames(data, size, hop, each) {
    const w = hann(size), re = new Float64Array(size), im = new Float64Array(size), mags = new Float64Array(size / 2);
    let f = 0;
    for (let start = 0; start + size <= data.length; start += hop, f++) {
      for (let i = 0; i < size; i++) { re[i] = data[start + i] * w[i]; im[i] = 0; }
      fft(re, im);
      for (let k = 0; k < size / 2; k++) mags[k] = Math.hypot(re[k], im[k]);
      each(f, mags);
    }
    return f;
  }

  // ---------- Key and scale ----------
  // Every scale we test, as semitone steps above the key note.
  const SCALES = [
    { name: 'Major', steps: [0, 2, 4, 5, 7, 9, 11], family: 'major', about: 'the everyday major scale (Ionian)' },
    { name: 'Natural minor', steps: [0, 2, 3, 5, 7, 8, 10], family: 'minor', about: 'the everyday minor scale (Aeolian)' },
    { name: 'Harmonic minor', steps: [0, 2, 3, 5, 7, 8, 11], family: 'minor', about: 'minor with a raised 7th' },
    { name: 'Melodic minor', steps: [0, 2, 3, 5, 7, 9, 11], family: 'minor', about: 'minor with a raised 6th and 7th (jazz minor)' },
    { name: 'Dorian', steps: [0, 2, 3, 5, 7, 9, 10], family: 'minor', about: 'minor with a major 6th' },
    { name: 'Phrygian', steps: [0, 1, 3, 5, 7, 8, 10], family: 'minor', about: 'minor with a flat 2nd' },
    { name: 'Locrian', steps: [0, 1, 3, 5, 6, 8, 10], family: 'minor', about: 'minor with a flat 2nd and flat 5th' },
    { name: 'Lydian', steps: [0, 2, 4, 6, 7, 9, 11], family: 'major', about: 'major with a raised 4th' },
    { name: 'Mixolydian', steps: [0, 2, 4, 5, 7, 9, 10], family: 'major', about: 'major with a flat 7th' },
    { name: 'Major pentatonic', steps: [0, 2, 4, 7, 9], family: 'major', about: '5-note major scale' },
    { name: 'Minor pentatonic', steps: [0, 3, 5, 7, 10], family: 'minor', about: '5-note minor scale' },
    { name: 'Blues', steps: [0, 3, 5, 6, 7, 10], family: 'minor', about: 'minor pentatonic plus the flat 5th "blue note"' }
  ];
  // Krumhansl-Kessler key profiles: which notes sound most "at home" in a major or
  // minor key. Used to help decide which note is the key note.
  const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function corr(a, b) {
    const n = a.length; let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let s = 0, sa = 0, sb = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; s += x * y; sa += x * x; sb += y * y; }
    return s / Math.sqrt(sa * sb + 1e-12);
  }

  // How much of each note is sounding, in thirds of a semitone (36 bins) so records
  // that run a little sharp or flat (common on old 78s) still line up. Also a second
  // copy for just the bass range, since the bass usually sits on the key note.
  function chroma36(data, rate) {
    const size = 4096, hop = 1024, all = new Float64Array(36), bass = new Float64Array(36);
    const fHi = Math.min(1400, rate / 2 - 50);
    const binOf = new Int16Array(size / 2).fill(-1), isBass = new Uint8Array(size / 2);
    for (let k = 1; k < size / 2; k++) {
      const f = k * rate / size;
      if (f < 40 || f > fHi) continue;
      const midi = 69 + 12 * Math.log2(f / 440);
      binOf[k] = ((Math.round(midi * 3) % 36) + 36) % 36;
      isBass[k] = f < 200 ? 1 : 0;
    }
    frames(data, size, hop, (fi, mags) => {
      let total = 0;
      for (let k = 1; k < size / 2; k++) total += mags[k];
      if (total < 1e-6) return; // silence
      for (let k = 2; k < size / 2 - 1; k++) {
        const b = binOf[k];
        if (b < 0) continue;
        const m = mags[k];
        if (m > mags[k - 1] && m >= mags[k + 1]) { // spectral peaks only: the notes
          const v = Math.sqrt(m / total);
          all[b] += v;
          if (isBass[k]) bass[b] += v;
        }
      }
    });
    return { all, bass };
  }

  function fold(c36, off) {
    const c = new Float64Array(12);
    for (let p = 0; p < 12; p++) { const i = p * 3 + off; c[p] = c36[i] + 0.5 * (c36[(i + 35) % 36] + c36[(i + 1) % 36]); }
    const s = c.reduce((a, b) => a + b, 0) || 1;
    for (let p = 0; p < 12; p++) c[p] /= s;
    return c;
  }

  const MODE_MARGIN = 0.12;
  function detectKey(data, rate) {
    if (data.length < rate * 1.5) return null;
    const { all, bass } = chroma36(data, rate);
    // Tuning: which third-of-a-semitone the notes actually land on.
    let off = 0, bestE = -1;
    for (let o = 0; o < 3; o++) { let e = 0; for (let p = 0; p < 12; p++) e += all[p * 3 + o]; if (e > bestE) { bestE = e; off = o; } }
    const c = fold(all, off), b = fold(bass, off);
    if (!c.some((v) => v > 0)) return null;
    const hasBass = bass.reduce((a, v) => a + v, 0) > 0;

    // 1. Which notes are in use: score every scale on every key note. A scale scores
    //    well when its notes carry the sound and the notes outside it are quiet.
    //    Smaller scales (pentatonic) only win when the extra notes really are missing.
    // 2. Which of those notes is "home": the key profile plus the bass line.
    const results = [];
    for (let t = 0; t < 12; t++) {
      const rot = Array.from({ length: 12 }, (_, i) => c[(i + t) % 12]);
      const home = Math.max(corr(rot, MAJOR), corr(rot, MINOR));
      const bassHome = hasBass ? b[t] * 12 : 1; // 1 = an average share of the bass
      for (const sc of SCALES) {
        const tmpl = new Array(12).fill(0);
        for (const s of sc.steps) tmpl[s] = 1;
        tmpl[0] = 1.6; if (tmpl[7]) tmpl[7] = 1.3;           // key note and 5th weigh most
        const fit = corr(rot, tmpl);
        const inside = sc.steps.reduce((a, s) => a + rot[s], 0);  // share of sound inside the scale
        const fam = corr(rot, sc.family === 'major' ? MAJOR : MINOR);
        // A scale loses points for each of its notes that is barely played, so a scale
        // with an extra note (blues vs minor pentatonic) only wins if that note is heard.
        const avgIn = inside / sc.steps.length;
        const weak = sc.steps.filter((st) => rot[st] < 0.4 * avgIn).length;
        const score = fit + 0.6 * inside + 0.35 * fam + 0.25 * Math.min(2.5, bassHome) + 0.15 * home - 0.3 * weak;
        results.push({ tonic: t, scale: sc, score, fit, inside });
      }
    }
    results.sort((x, y) => y.score - x.score);
    let best = results[0];
    // Modes (Dorian, Mixolydian...) use the same seven notes as some plain major or
    // natural minor key, just centred on a different note. Plain major/minor are far
    // more common, so a mode only wins when it beats that version clearly.
    if (MODE_MARGIN && /^(Dorian|Phrygian|Lydian|Mixolydian|Locrian)$/.test(best.scale.name)) {
      const set = (r) => r.scale.steps.map((st) => (r.tonic + st) % 12).sort((a, b) => a - b).join();
      const plain = results.find((r) => (r.scale.name === 'Major' || r.scale.name === 'Natural minor') && set(r) === set(best));
      if (plain && best.score - plain.score < MODE_MARGIN) best = plain;
    }
    const second = results.find((r) => r.tonic !== best.tonic || r.scale !== best.scale);
    const gap = Math.abs(best.score - second.score);
    // Sure when the best scale clearly beats the runner-up (notes outside a scale are
    // never fully quiet, because every note has overtones that land on other notes).
    const confidence = gap > 0.1 ? 'high' : gap > 0.04 ? 'medium' : 'low';
    const tonic = NOTES[best.tonic];
    const notes = best.scale.steps.map((s) => NOTES[(best.tonic + s) % 12]);
    const relative = best.scale.name === 'Major' ? NOTES[(best.tonic + 9) % 12] + ' natural minor'
      : best.scale.name === 'Natural minor' ? NOTES[(best.tonic + 3) % 12] + ' major' : null;
    return {
      key: tonic + ' ' + best.scale.family, tonic, family: best.scale.family,
      scale: best.scale.name, about: best.scale.about, notes, relative, confidence,
      alt: NOTES[second.tonic] + ' ' + second.scale.name, score: +best.score.toFixed(3), inside: +best.inside.toFixed(3), gap: +gap.toFixed(3)
    };
  }

  // ---------- Tempo ----------
  // 1. "Onset strength": how much new sound starts in each 1/47th of a second
  //    (rises in loudness across the spectrum, i.e. hits and new notes).
  // 2. Find the repeating gap between onsets (autocorrelation), preferring the
  //    60–180 BPM range with a gentle lean toward typical beat tempos.
  function onsetEnvelope(data, rate) {
    const size = 256, hop = 64;
    const env = [];
    let prev = null;
    frames(data, size, hop, (fi, mags) => {
      const cur = new Float64Array(size / 2);
      for (let k = 1; k < size / 2; k++) cur[k] = Math.log1p(1000 * mags[k]);
      let flux = 0;
      if (prev) for (let k = 1; k < size / 2; k++) { const d = cur[k] - prev[k]; if (d > 0) flux += d; }
      env.push(flux);
      prev = cur;
    });
    // Remove the slow-moving average so only the hits remain.
    const n = env.length, out = new Float64Array(n), w = 16;
    for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j++) { s += env[j]; c++; }
      out[i] = Math.max(0, env[i] - s / c);
    }
    return { env: out, fps: rate / hop };
  }

  function detectTempo(data, rate) {
    if (data.length < rate * 5) return null;
    const { env, fps } = onsetEnvelope(data, rate);
    const n = env.length;
    const ac = (lag) => { let s = 0; for (let i = lag; i < n; i++) s += env[i] * env[i - lag]; return s / (n - lag); };
    const zero = ac(0) || 1e-12;
    const lagMin = Math.floor(fps * 60 / 200), lagMax = Math.ceil(fps * 60 / 50);
    const acs = new Float64Array(lagMax + 2);
    for (let l = 1; l <= lagMax + 1; l++) acs[l] = ac(l) / zero;
    // Score each candidate: its own repetition plus its double (bars line up too),
    // weighted toward 120 BPM (one octave either side still scores well).
    let best = -1, bestLag = 0;
    for (let l = lagMin; l <= lagMax; l++) {
      if (!(acs[l] >= acs[l - 1] && acs[l] >= acs[l + 1])) continue; // local peak
      const bpm = 60 * fps / l;
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
      const twice = 2 * l <= lagMax + 1 ? acs[2 * l] : (2 * l < n ? ac(2 * l) / zero : 0);
      const s = (acs[l] + 0.5 * Math.max(0, twice)) * prior;
      if (s > best) { best = s; bestLag = l; }
    }
    if (!bestLag) return null;
    // Sharpen the estimate between frames (parabolic fit).
    const y0 = acs[bestLag - 1], y1 = acs[bestLag], y2 = acs[bestLag + 1];
    const den = y0 - 2 * y1 + y2;
    const lag = bestLag + (den !== 0 ? 0.5 * (y0 - y2) / den : 0);
    let bpm = 60 * fps / lag;
    // How clearly the beat repeats: peak height against the typical level.
    let mean = 0; for (let l = lagMin; l <= lagMax; l++) mean += acs[l]; mean /= (lagMax - lagMin + 1);
    const strength = (y1 - mean) / (1 - mean + 1e-9);
    const confidence = strength > 0.25 ? 'high' : strength > 0.1 ? 'medium' : 'low';
    return { bpm: Math.round(bpm * 10) / 10, half: Math.round(bpm * 5) / 10, double: Math.round(bpm * 20) / 10, confidence, strength: +strength.toFixed(3) };
  }

  root.CrateAnalysis = { detectKey, detectTempo, NOTES };
})(typeof window !== 'undefined' ? window : globalThis);
