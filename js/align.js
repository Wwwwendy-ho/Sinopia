// Automatic alignment: estimate the transform that maps one image onto another:
// uniform scale and translation, plus a rotation ONLY when the caller allows one
// (options.maxRotation, in radians; the default 0 searches angle 0 alone, so an
// automatic match never tilts the drawing). Everything runs in the browser.
//
// Method: both images are reduced to small locally-normalised edge maps (so a
// pencil drawing and a photo are compared by structure, not tone). A coarse grid
// of scales and rotations is tried; for each, the best translation is found in
// one step by FFT cross-correlation. The best candidates are refined at a higher
// resolution with progressively finer steps. The normalised correlation peak
// (ncc) and its peak-to-sidelobe ratio (psr) say how trustworthy the match is.
//
// `alignCore` is self-contained on purpose: its source text is also used to
// build the Web Worker (via a Blob, which works from file:// too).

(() => {
  'use strict';
  const DC = (window.DrawingCompare = window.DrawingCompare || {});

  const RASTER_MAX = 256; // longest side of the luminance raster handed to the matcher
  // Acceptance thresholds, set between the clusters seen in synthetic tests:
  // true matches scored ncc 0.43-0.73 / psr 21-35, unrelated pairs 0.26-0.35 / 13-17.
  // (Re-measured with the synthetic suite: see README "Auto-align".) Matches whose
  // best scale/rotation sits on the edge of the search range are also rejected.
  const NCC_MIN = 0.4;
  const PSR_MIN = 19;

  /**
   * @param {{data: Float32Array, w: number, h: number, k: number}} moving  luminance raster; k = source px per raster px
   * @param {{data: Float32Array, w: number, h: number, k: number}} fixed
   * @param {(progress: number) => void} [report]
   * @param {{maxRotation?: number}} [opts]  largest rotation searched, in radians (default 0 = none)
   * @returns {{s:number, theta:number, tx:number, ty:number, ncc:number, psr:number}}
   *   Maps moving -> fixed in centred, oriented source pixels: pf = s * R(theta) * pm + t.
   */
  function alignCore(moving, fixed, report, opts) {
    const SCALE_OCTAVE_STEPS = 8; // coarse scale step = 2^(1/8) ~ 9%
    const SCALE_RANGE = 10; // +-10 steps = 0.42x .. 2.4x
    // Rotation is searched only up to the caller's cap (0 = angle 0 alone). The step divides the cap
    // evenly (about 4 degrees), so the search never reaches past it.
    const MAX_ROT = Math.max(0, Number(opts && opts.maxRotation) || 0);
    const ROT_RANGE = MAX_ROT > 1e-6 ? Math.max(1, Math.ceil(MAX_ROT / ((4 * Math.PI) / 180) - 1e-9)) : 0;
    const ROT_STEP = ROT_RANGE ? MAX_ROT / ROT_RANGE : 0;

    // ---- FFT (radix-2, in place) ----
    const tables = {};
    function table(n) {
      if (tables[n]) return tables[n];
      const rev = new Uint32Array(n);
      let bits = 0;
      while (1 << bits < n) bits++;
      for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
        rev[i] = r;
      }
      const cos = new Float64Array(n / 2);
      const sin = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        cos[i] = Math.cos((2 * Math.PI * i) / n);
        sin[i] = Math.sin((2 * Math.PI * i) / n);
      }
      return (tables[n] = { rev, cos, sin });
    }
    function fft(re, im, n, inverse) {
      const { rev, cos, sin } = table(n);
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1;
        const step = n / len;
        for (let i = 0; i < n; i += len) {
          for (let k = 0, idx = 0; k < half; k++, idx += step) {
            const wr = cos[idx];
            const wi = inverse ? sin[idx] : -sin[idx];
            const a = i + k;
            const b = a + half;
            const xr = re[b] * wr - im[b] * wi;
            const xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr; im[b] = im[a] - xi;
            re[a] += xr; im[a] += xi;
          }
        }
      }
    }
    function fft2(re, im, n, inverse) {
      for (let r = 0; r < n; r++) fft(re.subarray(r * n, r * n + n), im.subarray(r * n, r * n + n), n, inverse);
      const cr = new Float64Array(n);
      const ci = new Float64Array(n);
      for (let c = 0; c < n; c++) {
        for (let r = 0; r < n; r++) { cr[r] = re[r * n + c]; ci[r] = im[r * n + c]; }
        fft(cr, ci, n, inverse);
        for (let r = 0; r < n; r++) { re[r * n + c] = cr[r]; im[r * n + c] = ci[r]; }
      }
    }

    // ---- image helpers ----
    function halve(img) {
      const w = img.w >> 1;
      const h = img.h >> 1;
      const out = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = 2 * y * img.w + 2 * x;
          out[y * w + x] = (img.data[i] + img.data[i + 1] + img.data[i + img.w] + img.data[i + img.w + 1]) / 4;
        }
      }
      return { data: out, w, h, k: img.k * (img.w / w) };
    }
    function boxBlur(src, w, h, r) {
      const tmp = new Float32Array(w * h);
      const out = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let sum = 0, n = 0;
          for (let d = -r; d <= r; d++) {
            const xx = x + d;
            if (xx >= 0 && xx < w) { sum += src[y * w + xx]; n++; }
          }
          tmp[y * w + x] = sum / n;
        }
      }
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let sum = 0, n = 0;
          for (let d = -r; d <= r; d++) {
            const yy = y + d;
            if (yy >= 0 && yy < h) { sum += tmp[yy * w + x]; n++; }
          }
          out[y * w + x] = sum / n;
        }
      }
      return out;
    }
    /**
     * Gradient magnitude at full raster resolution. The pyramid is built from this
     * edge-energy map (not from luminance) so thin pencil lines survive downscaling.
     */
    function gradient(img) {
      const { w, h } = img;
      const g = boxBlur(img.data, w, h, 1);
      const mag = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const y0 = Math.max(0, y - 1), y1 = Math.min(h - 1, y + 1);
        for (let x = 0; x < w; x++) {
          const x0 = Math.max(0, x - 1), x1 = Math.min(w - 1, x + 1);
          const gx = g[y0 * w + x1] + 2 * g[y * w + x1] + g[y1 * w + x1] - g[y0 * w + x0] - 2 * g[y * w + x0] - g[y1 * w + x0];
          const gy = g[y1 * w + x0] + 2 * g[y1 * w + x] + g[y1 * w + x1] - g[y0 * w + x0] - 2 * g[y0 * w + x] - g[y0 * w + x1];
          mag[y * w + x] = Math.sqrt(gx * gx + gy * gy);
        }
      }
      return { data: mag, w, h, k: img.k };
    }
    /** Locally normalised edge energy, zero-mean, tapered at the borders. */
    function features(img) {
      const { w, h } = img;
      const mag = img.data;
      let mean = 0;
      for (let i = 0; i < mag.length; i++) mean += mag[i];
      mean /= w * h;
      const local = boxBlur(mag, w, h, Math.max(3, Math.round(Math.max(w, h) / 10)));
      const out = new Float32Array(w * h);
      let sum = 0;
      for (let i = 0; i < out.length; i++) {
        out[i] = Math.min(4, mag[i] / (local[i] + 0.5 * mean + 1e-6));
        sum += out[i];
      }
      const avg = sum / out.length;
      const smooth = boxBlur(out, w, h, 1);
      const edge = Math.max(2, Math.round(Math.min(w, h) * 0.08));
      for (let y = 0; y < h; y++) {
        const wy = Math.min(1, (Math.min(y, h - 1 - y) + 0.5) / edge);
        for (let x = 0; x < w; x++) {
          const wx = Math.min(1, (Math.min(x, w - 1 - x) + 0.5) / edge);
          smooth[y * w + x] = (smooth[y * w + x] - avg) * wx * wy;
        }
      }
      return { data: smooth, w, h, k: img.k };
    }
    /** Resample `feat` scaled by s and rotated by theta into a centred P x P grid; returns its energy. */
    function warp(feat, s, theta, P, out) {
      const { data, w, h } = feat;
      const c = Math.cos(theta) / s;
      const sn = Math.sin(theta) / s;
      const half = P / 2;
      let energy = 0;
      for (let gy = 0; gy < P; gy++) {
        const uy = gy + 0.5 - half;
        for (let gx = 0; gx < P; gx++) {
          const ux = gx + 0.5 - half;
          const px = ux * c + uy * sn + w / 2 - 0.5;
          const py = -ux * sn + uy * c + h / 2 - 0.5;
          let v = 0;
          if (px >= 0 && py >= 0 && px <= w - 1 && py <= h - 1) {
            const x0 = Math.floor(px), y0 = Math.floor(py);
            const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
            const fx = px - x0, fy = py - y0;
            v = (data[y0 * w + x0] * (1 - fx) + data[y0 * w + x1] * fx) * (1 - fy) +
                (data[y1 * w + x0] * (1 - fx) + data[y1 * w + x1] * fx) * fy;
          }
          out[gy * P + gx] = v;
          energy += v * v;
        }
      }
      return energy;
    }

    /**
     * A matcher for one resolution level: the fixed image's spectrum is computed once.
     * Candidates are evaluated two at a time: two real images packed into the real and
     * imaginary parts of one complex FFT, so each pair costs two FFTs instead of six.
     * Returns evaluateMany(list of [s, theta], wantPsr) -> list of results.
     */
    function makeLevel(movFeat, fixFeat, P) {
      const n2 = P * P;
      const Fr = new Float64Array(n2);
      const Fi = new Float64Array(n2);
      const fixEnergy = warp(fixFeat, 1, 0, P, Fr);
      fft2(Fr, Fi, P, false);
      const re = new Float64Array(n2);
      const im = new Float64Array(n2);
      const cr = new Float64Array(n2);
      const ci = new Float64Array(n2);
      const sub = (a, b, c) => {
        const d = a - 2 * b + c;
        return Math.abs(d) < 1e-12 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d));
      };
      /** Peak, sub-pixel offset and (optionally) peak-to-sidelobe ratio of a correlation surface. */
      function peak(buf, energy, s, theta, wantPsr) {
        let best = -Infinity, bi = 0;
        for (let i = 0; i < n2; i++) if (buf[i] > best) { best = buf[i]; bi = i; }
        const bx = bi % P, by = (bi - bx) / P;
        const at = (x, y) => buf[((y + P) % P) * P + ((x + P) % P)];
        let dx = bx + sub(at(bx - 1, by), best, at(bx + 1, by));
        let dy = by + sub(at(bx, by - 1), best, at(bx, by + 1));
        if (dx > P / 2) dx -= P;
        if (dy > P / 2) dy -= P;
        let psr = 0;
        if (wantPsr) {
          let sum = 0, sq = 0, n = 0;
          const guard = Math.max(4, P >> 4);
          for (let y = 0; y < P; y++) {
            const ddy = Math.min(Math.abs(y - by), P - Math.abs(y - by));
            for (let x = 0; x < P; x++) {
              const ddx = Math.min(Math.abs(x - bx), P - Math.abs(x - bx));
              if (ddx <= guard && ddy <= guard) continue;
              const v = buf[y * P + x];
              sum += v; sq += v * v; n++;
            }
          }
          const mean = sum / n;
          const sd = Math.sqrt(Math.max(1e-18, sq / n - mean * mean));
          psr = (best - mean) / sd;
        }
        return { ncc: best / n2 / Math.sqrt(energy * fixEnergy), dx, dy, psr, s, theta };
      }
      const empty = (s, theta) => ({ ncc: 0, dx: 0, dy: 0, psr: 0, s, theta });

      function pair(a, b, wantPsr) {
        const e1 = warp(movFeat, a[0], a[1], P, re);
        const e2 = b ? warp(movFeat, b[0], b[1], P, im) : (im.fill(0), 0);
        fft2(re, im, P, false);
        for (let ky = 0; ky < P; ky++) {
          const ny = ((P - ky) % P) * P;
          for (let kx = 0; kx < P; kx++) {
            const k = ky * P + kx, kn = ny + ((P - kx) % P);
            const zr = re[k], zi = im[k], wr = re[kn], wi = im[kn];
            // Spectra of the two real inputs: M1 = (Z + conj Z(-k)) / 2, M2 = (Z - conj Z(-k)) / 2i.
            const m1r = (zr + wr) / 2, m1i = (zi - wi) / 2;
            const m2r = (zi + wi) / 2, m2i = (wr - zr) / 2;
            // G = F * conj(M); the packed result is G1 + i*G2.
            const g1r = Fr[k] * m1r + Fi[k] * m1i, g1i = Fi[k] * m1r - Fr[k] * m1i;
            const g2r = Fr[k] * m2r + Fi[k] * m2i, g2i = Fi[k] * m2r - Fr[k] * m2i;
            cr[k] = g1r - g2i;
            ci[k] = g1i + g2r;
          }
        }
        fft2(cr, ci, P, true);
        const bad = (e) => e < 1e-9 || fixEnergy < 1e-9;
        const r1 = bad(e1) ? empty(a[0], a[1]) : peak(cr, e1, a[0], a[1], wantPsr);
        const r2 = !b ? null : bad(e2) ? empty(b[0], b[1]) : peak(ci, e2, b[0], b[1], wantPsr);
        return [r1, r2];
      }

      return function evaluateMany(list, wantPsr) {
        const out = [];
        for (let i = 0; i < list.length; i += 2) {
          const [r1, r2] = pair(list[i], list[i + 1], wantPsr);
          out.push(r1);
          if (r2) out.push(r2);
        }
        return out;
      };
    }

    // ---- pyramid: ~128 px for refinement, ~64 px for the coarse search ----
    const reduce = (img, target) => {
      let out = img;
      while (Math.max(out.w, out.h) > target * 1.5) out = halve(out);
      return out;
    };
    const movB = reduce(gradient(moving), 128), fixB = reduce(gradient(fixed), 128);
    const movA = reduce(movB, 64), fixA = reduce(fixB, 64);
    const pow2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };

    // ---- coarse search over scale x rotation ----
    const PA = pow2(2 * Math.max(movA.w, movA.h, fixA.w, fixA.h));
    const evalA = makeLevel(features(movA), features(fixA), PA);
    const coarse = [];
    const total = (2 * SCALE_RANGE + 1) * (2 * ROT_RANGE + 1);
    // Without rotation each scale is a single job, so several scales go through together (jobs are paired per FFT).
    const perBatch = ROT_RANGE ? 1 : 6;
    for (let si0 = -SCALE_RANGE; si0 <= SCALE_RANGE; si0 += perBatch) {
      const jobs = [], meta = [];
      for (let si = si0; si < si0 + perBatch && si <= SCALE_RANGE; si++) {
        for (let ri = -ROT_RANGE; ri <= ROT_RANGE; ri++) {
          jobs.push([Math.pow(2, si / SCALE_OCTAVE_STEPS), ri * ROT_STEP]);
          meta.push([si, ri]);
        }
      }
      evalA(jobs, false).forEach((r, k) => {
        r.si = meta[k][0]; r.ri = meta[k][1];
        coarse.push(r);
      });
      if (report) report((0.6 * coarse.length) / total);
    }
    coarse.sort((a, b) => b.ncc - a.ncc);
    // A winner on the edge of the searched range usually means the true transform
    // lies outside it: the result is then only a clamped guess and must not be trusted.
    const atEdge = Math.abs(coarse[0].si) === SCALE_RANGE || (ROT_RANGE > 0 && Math.abs(coarse[0].ri) === ROT_RANGE);
    const candidates = [coarse[0]];
    const second = coarse.find((c) => Math.abs(c.si - coarse[0].si) > 1 || Math.abs(c.ri - coarse[0].ri) > 1);
    if (second) candidates.push(second);

    // ---- refine each candidate at the finer level ----
    const PB = pow2(2 * Math.max(movB.w, movB.h, fixB.w, fixB.h));
    const evalB = makeLevel(features(movB), features(fixB), PB);
    // 3x3 pattern search around the current best, halving the step each pass.
    const PASSES = 6;
    let sStep = 1 / (2 * SCALE_OCTAVE_STEPS); // in octaves
    let rStep = ROT_STEP / 2; // stays 0 when rotation is not allowed
    const around = (best, skipCentre) => {
      const s0 = best.s, t0 = best.theta;
      const jobs = [];
      for (let i = -1; i <= 1; i++) {
        for (let j = rStep ? -1 : 0; j <= (rStep ? 1 : 0); j++) {
          if (skipCentre && i === 0 && j === 0) continue;
          const t = t0 + j * rStep;
          if (Math.abs(t) > MAX_ROT + 1e-9) continue; // never past the cap
          jobs.push([s0 * Math.pow(2, i * sStep), t]);
        }
      }
      for (const r of evalB(jobs, false)) if (r.ncc > best.ncc) best = r;
      return best;
    };
    // First pass for every candidate; only the winner is refined further.
    let bestOverall = null;
    candidates.forEach((cand, ci) => {
      const best = around({ ncc: -1, s: cand.s, theta: cand.theta }, false);
      if (!bestOverall || best.ncc > bestOverall.ncc) bestOverall = best;
      if (report) report(0.6 + (0.1 * (ci + 1)) / candidates.length);
    });
    for (let pass = 1; pass < PASSES; pass++) {
      sStep /= 2;
      rStep /= 2;
      bestOverall = around(bestOverall, true);
      if (report) report(0.7 + (0.3 * pass) / (PASSES - 1));
    }

    const fin = evalB([[bestOverall.s, bestOverall.theta]], true)[0];
    return {
      s: (fin.s * fixB.k) / movB.k,
      theta: fin.theta,
      tx: fin.dx * fixB.k,
      ty: fin.dy * fixB.k,
      ncc: fin.ncc,
      psr: fin.psr,
      atEdge,
    };
  }

  /**
   * Luminance raster of an image in its displayed orientation (flips and 90-degree
   * turns applied), longest side RASTER_MAX.
   * @param {{source: HTMLCanvasElement, flipH: boolean, flipV: boolean, rotation: number}} img
   */
  function rasterize(img, maxSide = RASTER_MAX) {
    const turned = img.rotation % 180 !== 0;
    const bw = turned ? img.source.height : img.source.width;
    const bh = turned ? img.source.width : img.source.height;
    const f = maxSide / Math.max(bw, bh);
    const w = Math.max(8, Math.round(bw * f));
    const h = Math.max(8, Math.round(bh * f));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(w / 2, h / 2);
    ctx.scale(img.flipH ? -1 : 1, img.flipV ? -1 : 1);
    ctx.rotate((img.rotation * Math.PI) / 180);
    ctx.scale(w / bw, h / bh);
    ctx.drawImage(img.source, -img.source.width / 2, -img.source.height / 2);
    const px = ctx.getImageData(0, 0, w, h).data;
    const data = new Float32Array(w * h);
    for (let i = 0; i < data.length; i++) {
      data[i] = (0.2126 * px[4 * i] + 0.7152 * px[4 * i + 1] + 0.0722 * px[4 * i + 2]) / 255;
    }
    return { data, w, h, k: bw / w };
  }

  /**
   * Multi-scale Chamfer distance-transform matcher on NMS-cleaned edge maps.
   * Always returns `confident: false` (offered-only); never silently applied.
   */
  function chamferCore(moving, fixed, report, opts = {}) {
    const MAX_ROT = Math.max(0, Number(opts.maxRotation) || 0);
    const SCALE_OCTAVE_STEPS = 8;
    const SCALE_RANGE = 16;
    const ROT_STEP = (2.5 * Math.PI) / 180;
    const ROT_RANGE = MAX_ROT > 0 ? Math.max(1, Math.round(MAX_ROT / ROT_STEP)) : 0;

    function halve(img) {
      const w = img.w >> 1, h = img.h >> 1;
      const out = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = 2 * y * img.w + 2 * x;
          out[y * w + x] = 0.25 * (img.data[i] + img.data[i + 1] + img.data[i + img.w] + img.data[i + img.w + 1]);
        }
      }
      return { data: out, w, h, k: img.k * 2 };
    }

    function edgeMap(img) {
      const { data, w, h } = img, n = w * h;
      const gx = new Float32Array(n), gy = new Float32Array(n), mag = new Float32Array(n);
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const dx = (data[i + 1 - w] + 2 * data[i + 1] + data[i + 1 + w]) - (data[i - 1 - w] + 2 * data[i - 1] + data[i - 1 + w]);
          const dy = (data[i + w - 1] + 2 * data[i + w] + data[i + w + 1]) - (data[i - w - 1] + 2 * data[i - w] + data[i - w + 1]);
          gx[i] = dx; gy[i] = dy; mag[i] = Math.hypot(dx, dy);
        }
      }
      const nms = new Float32Array(n), vals = [];
      for (let y = 2; y < h - 2; y++) {
        for (let x = 2; x < w - 2; x++) {
          const i = y * w + x, m = mag[i];
          if (m <= 1e-4) continue;
          const ax = Math.abs(gx[i]), ay = Math.abs(gy[i]);
          let m1 = 0, m2 = 0;
          if (ax > ay * 2.414) { m1 = mag[i - 1]; m2 = mag[i + 1]; }
          else if (ay > ax * 2.414) { m1 = mag[i - w]; m2 = mag[i + w]; }
          else if (gx[i] * gy[i] > 0) { m1 = mag[i - w - 1]; m2 = mag[i + w + 1]; }
          else { m1 = mag[i - w + 1]; m2 = mag[i + w - 1]; }
          if (m >= m1 && m >= m2) { nms[i] = m; vals.push(m); }
        }
      }
      vals.sort((a, b) => a - b);
      const p95 = vals.length ? vals[Math.floor(vals.length * 0.95)] : 1;
      const thr = Math.max(0.05, 0.22 * p95);
      const bin = new Uint8Array(n);
      for (let i = 0; i < n; i++) if (nms[i] >= thr) bin[i] = 1;
      return { bin, w, h, k: img.k };
    }

    function chamferDT(bin, w, h) {
      const dt = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) dt[i] = bin[i] ? 0 : 1e6;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (!dt[i]) continue;
          let v = dt[i];
          if (x > 0) v = Math.min(v, dt[i - 1] + 1);
          if (y > 0) {
            v = Math.min(v, dt[i - w] + 1);
            if (x > 0) v = Math.min(v, dt[i - w - 1] + 1.414);
            if (x < w - 1) v = Math.min(v, dt[i - w + 1] + 1.414);
          }
          dt[i] = v;
        }
      }
      for (let y = h - 1; y >= 0; y--) {
        for (let x = w - 1; x >= 0; x--) {
          const i = y * w + x;
          let v = dt[i];
          if (x < w - 1) v = Math.min(v, dt[i + 1] + 1);
          if (y < h - 1) {
            v = Math.min(v, dt[i + w] + 1);
            if (x < w - 1) v = Math.min(v, dt[i + w + 1] + 1.414);
            if (x > 0) v = Math.min(v, dt[i + w - 1] + 1.414);
          }
          dt[i] = v;
        }
      }
      return dt;
    }

    function edgeToSurf(e, sigma, isSurface) {
      const { bin, w, h } = e, out = new Float32Array(w * h);
      if (!isSurface) {
        let sum = 0;
        for (let i = 0; i < w * h; i++) { out[i] = bin[i]; sum += bin[i]; }
        const m = sum / (w * h);
        for (let i = 0; i < w * h; i++) out[i] -= m;
        return { data: out, w, h };
      }
      const dt = chamferDT(bin, w, h), inv2s2 = 1 / (2 * sigma * sigma);
      let sum = 0;
      for (let i = 0; i < w * h; i++) { const v = Math.exp(-(dt[i] * dt[i]) * inv2s2); out[i] = v; sum += v; }
      const m = sum / (w * h);
      for (let i = 0; i < w * h; i++) out[i] -= m;
      return { data: out, w, h, dt };
    }

    function fft2(re, im, N, invert) {
      const bits = Math.round(Math.log2(N));
      function fft1(ar, ai, stride, offset) {
        for (let i = 0; i < N; i++) {
          let j = 0;
          for (let b = 0; b < bits; b++) if ((i >> b) & 1) j |= 1 << (bits - 1 - b);
          if (j > i) {
            const p = offset + i * stride, q = offset + j * stride;
            let t = ar[p]; ar[p] = ar[q]; ar[q] = t;
            t = ai[p]; ai[p] = ai[q]; ai[q] = t;
          }
        }
        const sign = invert ? 1 : -1;
        for (let size = 2; size <= N; size <<= 1) {
          const half = size >> 1, ang = (sign * 2 * Math.PI) / size;
          const wpr = Math.cos(ang), wpi = Math.sin(ang);
          for (let start = 0; start < N; start += size) {
            let wr = 1, wi = 0;
            for (let k = 0; k < half; k++) {
              const p = offset + (start + k) * stride, q = p + half * stride;
              const tr = wr * ar[q] - wi * ai[q], ti = wr * ai[q] + wi * ar[q];
              ar[q] = ar[p] - tr; ai[q] = ai[p] - ti;
              ar[p] += tr; ai[p] += ti;
              const nr = wr * wpr - wi * wpi; wi = wr * wpi + wi * wpr; wr = nr;
            }
          }
        }
        if (invert) for (let i = 0; i < N; i++) { ar[offset + i * stride] /= N; ai[offset + i * stride] /= N; }
      }
      for (let y = 0; y < N; y++) fft1(re, im, 1, y * N);
      for (let x = 0; x < N; x++) fft1(re, im, N, x);
    }

    function warp(feat, s, theta, P, out) {
      out.fill(0);
      const { data: src, w, h } = feat;
      const hw = w / 2, hh = h / 2, c = Math.cos(theta) / s, sn = Math.sin(theta) / s;
      let energy = 0;
      for (let y = 0; y < P; y++) {
        const dy = y - P / 2;
        for (let x = 0; x < P; x++) {
          const dx = x - P / 2;
          const sx = c * dx + sn * dy + hw, sy = -sn * dx + c * dy + hh;
          if (sx < 0 || sy < 0 || sx >= w - 1 || sy >= h - 1) continue;
          const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0, i = y0 * w + x0;
          const v = (src[i] * (1 - fx) + src[i + 1] * fx) * (1 - fy) + (src[i + w] * (1 - fx) + src[i + w + 1] * fx) * fy;
          out[y * P + x] = v; energy += v * v;
        }
      }
      return energy;
    }

    function makeLevel(movF, fixF, P) {
      const n2 = P * P, Fr = new Float64Array(n2), Fi = new Float64Array(n2);
      const fixEnergy = warp(fixF, 1, 0, P, Fr);
      fft2(Fr, Fi, P, false);
      const re = new Float64Array(n2), im = new Float64Array(n2), cr = new Float64Array(n2), ci = new Float64Array(n2);
      const sub = (a, b, c) => { const d = a - 2 * b + c; return Math.abs(d) < 1e-12 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d)); };
      function peak(buf, energy, s, theta, wantPsr) {
        let best = -Infinity, bi = 0;
        for (let i = 0; i < n2; i++) if (buf[i] > best) { best = buf[i]; bi = i; }
        const bx = bi % P, by = (bi - bx) / P, at = (x, y) => buf[((y + P) % P) * P + ((x + P) % P)];
        let dx = bx + sub(at(bx - 1, by), best, at(bx + 1, by)), dy = by + sub(at(bx, by - 1), best, at(bx, by + 1));
        if (dx > P / 2) dx -= P; if (dy > P / 2) dy -= P;
        let psr = 0;
        if (wantPsr) {
          let sum = 0, sq = 0, n = 0, guard = Math.max(4, P >> 4);
          for (let y = 0; y < P; y++) {
            const ddy = Math.min(Math.abs(y - by), P - Math.abs(y - by));
            for (let x = 0; x < P; x++) {
              const ddx = Math.min(Math.abs(x - bx), P - Math.abs(x - bx));
              if (ddx <= guard && ddy <= guard) continue;
              const v = buf[y * P + x]; sum += v; sq += v * v; n++;
            }
          }
          const mean = sum / n, sd = Math.sqrt(Math.max(1e-18, sq / n - mean * mean));
          psr = (best - mean) / sd;
        }
        return { ncc: best / n2 / Math.sqrt(energy * fixEnergy), dx, dy, psr, s, theta };
      }
      return (list, wantPsr) => {
        const out = [];
        for (let i = 0; i < list.length; i += 2) {
          const a = list[i], b = list[i + 1];
          const e1 = warp(movF, a[0], a[1], P, re), e2 = b ? warp(movF, b[0], b[1], P, im) : (im.fill(0), 0);
          fft2(re, im, P, false);
          for (let ky = 0; ky < P; ky++) {
            const ny = ((P - ky) % P) * P;
            for (let kx = 0; kx < P; kx++) {
              const k = ky * P + kx, kn = ny + ((P - kx) % P), zr = re[k], zi = im[k], wr = re[kn], wi = im[kn];
              const m1r = (zr + wr) / 2, m1i = (zi - wi) / 2, m2r = (zi + wi) / 2, m2i = (wr - zr) / 2;
              cr[k] = (Fr[k] * m1r + Fi[k] * m1i) - (Fi[k] * m2r - Fr[k] * m2i);
              ci[k] = (Fi[k] * m1r - Fr[k] * m1i) + (Fr[k] * m2r + Fi[k] * m2i);
            }
          }
          fft2(cr, ci, P, true);
          const bad = e => e < 1e-9 || fixEnergy < 1e-9;
          out.push(bad(e1) ? { ncc: 0, dx: 0, dy: 0, psr: 0, s: a[0], theta: a[1] } : peak(cr, e1, a[0], a[1], wantPsr));
          if (b) out.push(bad(e2) ? { ncc: 0, dx: 0, dy: 0, psr: 0, s: b[0], theta: b[1] } : peak(ci, e2, b[0], b[1], wantPsr));
        }
        return out;
      };
    }

    const reduce = (img, target) => { let out = img; while (Math.max(out.w, out.h) > target * 1.5) out = halve(out); return out; };
    const movB = reduce(moving, 128), fixB = reduce(fixed, 128);
    const movA = reduce(movB, 64), fixA = reduce(fixB, 64);
    const emA = edgeMap(movA), efA = edgeMap(fixA), emB = edgeMap(movB), efB = edgeMap(fixB);
    const pow2 = n => { let p = 1; while (p < n) p <<= 1; return p; };
    const PA = pow2(2 * Math.max(movA.w, movA.h, fixA.w, fixA.h));
    const evalA = makeLevel(edgeToSurf(emA, 2.0, false), edgeToSurf(efA, 2.0, true), PA);
    const coarse = [];
    const perBatch = ROT_RANGE ? 1 : 6;
    for (let si0 = -SCALE_RANGE; si0 <= SCALE_RANGE; si0 += perBatch) {
      const jobs = [], meta = [];
      for (let si = si0; si < si0 + perBatch && si <= SCALE_RANGE; si++) {
        for (let ri = -ROT_RANGE; ri <= ROT_RANGE; ri++) { jobs.push([Math.pow(2, si / SCALE_OCTAVE_STEPS), ri * ROT_STEP]); meta.push([si, ri]); }
      }
      evalA(jobs, false).forEach((r, k) => { r.si = meta[k][0]; r.ri = meta[k][1]; coarse.push(r); });
      if (report) report((0.6 * coarse.length) / ((2 * SCALE_RANGE + 1) * (2 * ROT_RANGE + 1)));
    }
    coarse.sort((a, b) => b.ncc - a.ncc);
    const atEdge = Math.abs(coarse[0].si) === SCALE_RANGE || (ROT_RANGE > 0 && Math.abs(coarse[0].ri) === ROT_RANGE);
    const candidates = [coarse[0]];
    const second = coarse.find(c => Math.abs(c.si - coarse[0].si) > 1 || Math.abs(c.ri - coarse[0].ri) > 1);
    if (second) candidates.push(second);

    const PB = pow2(2 * Math.max(movB.w, movB.h, fixB.w, fixB.h));
    const fixSurfB = edgeToSurf(efB, 1.6, true);
    const evalB = makeLevel(edgeToSurf(emB, 1.6, false), fixSurfB, PB);
    let sStep = 1 / (2 * SCALE_OCTAVE_STEPS), rStep = ROT_STEP / 2;
    const around = (best, skip) => {
      const jobs = [];
      for (let i = -1; i <= 1; i++) for (let j = rStep ? -1 : 0; j <= (rStep ? 1 : 0); j++) {
        if (skip && i === 0 && j === 0) continue;
        const t = best.theta + j * rStep; if (Math.abs(t) > MAX_ROT + 1e-9) continue;
        jobs.push([best.s * Math.pow(2, i * sStep), t]);
      }
      for (const r of evalB(jobs, false)) if (r.ncc > best.ncc) best = r;
      return best;
    };
    let bestOverall = null;
    for (const cand of candidates) {
      const b = around({ ncc: -1, s: cand.s, theta: cand.theta }, false);
      if (!bestOverall || b.ncc > bestOverall.ncc) bestOverall = b;
    }
    for (let pass = 1; pass < 5; pass++) { sStep /= 2; rStep /= 2; bestOverall = around(bestOverall, true); }
    const fin = evalB([[bestOverall.s, bestOverall.theta]], true)[0];
    // Symmetric Chamfer coverage at fine level
    const cs = Math.cos(fin.theta), sn = Math.sin(fin.theta);
    let mTot = 0, mHit = 0;
    const movWarped = new Uint8Array(efB.w * efB.h);
    for (let y = 0; y < emB.h; y++) for (let x = 0; x < emB.w; x++) {
      if (!emB.bin[y * emB.w + x]) continue;
      mTot++;
      const mx = x - emB.w / 2, my = y - emB.h / 2;
      const fx = Math.round(fin.s * (cs * mx - sn * my) + fin.dx + efB.w / 2);
      const fy = Math.round(fin.s * (sn * mx + cs * my) + fin.dy + efB.h / 2);
      if (fx >= 0 && fy >= 0 && fx < efB.w && fy < efB.h) {
        movWarped[fy * efB.w + fx] = 1;
        if (fixSurfB.dt[fy * efB.w + fx] <= 2.5) mHit++;
      }
    }
    const movDT = chamferDT(movWarped, efB.w, efB.h);
    let fTot = 0, fHit = 0;
    for (let i = 0; i < efB.w * efB.h; i++) if (efB.bin[i]) { fTot++; if (movDT[i] <= 2.5) fHit++; }
    const covM = mTot ? mHit / mTot : 0, covF = fTot ? fHit / fTot : 0;
    const cov = (covM + covF) > 1e-6 ? (2 * covM * covF) / (covM + covF) : 0;
    if (report) report(1);
    return { s: (fin.s * fixB.k) / movB.k, theta: fin.theta, tx: fin.dx * fixB.k, ty: fin.dy * fixB.k, ncc: cov, psr: fin.psr, covM, covF, atEdge };
  }

  // ---- worker plumbing (falls back to the main thread if workers are unavailable) ----
  let worker = null;
  let workerFailed = false;
  let seq = 0;
  const pending = new Map();

  function getWorker() {
    if (worker || workerFailed) return worker;
    try {
      const src = `${alignCore.toString()}
        ${chamferCore.toString()}
        onmessage = (e) => {
          const { id, moving, fixed, opts } = e.data;
          try {
            const fn = opts && opts.mode === 'chamfer' ? chamferCore : alignCore;
            const result = fn(moving, fixed, (p) => postMessage({ id, progress: p }), opts);
            postMessage({ id, result });
          } catch (err) {
            postMessage({ id, error: String(err) });
          }
        };`;
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      worker.onmessage = (e) => {
        const job = pending.get(e.data.id);
        if (!job) return;
        if (e.data.progress !== undefined) {
          if (job.onProgress) job.onProgress(e.data.progress);
          return;
        }
        pending.delete(e.data.id);
        if (e.data.error) job.reject(new Error(e.data.error));
        else job.resolve(e.data.result);
      };
      worker.onerror = () => {
        workerFailed = true;
        worker = null;
        for (const job of pending.values()) job.retry();
        pending.clear();
      };
    } catch {
      workerFailed = true;
      worker = null;
    }
    return worker;
  }

  function runInline(moving, fixed, onProgress, opts) {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          const fn = opts && opts.mode === 'chamfer' ? chamferCore : alignCore;
          resolve(fn(moving, fixed, onProgress, opts));
        } catch (err) {
          reject(err);
        }
      }, 30); // let the "Aligning…" state paint first
    });
  }

  /**
   * Estimate the transform taking `moving` onto `fixed` (both from rasterize()).
   * Resolves with { s, theta, tx, ty, ncc, psr, confident }. options.maxRotation (radians) caps the rotation
   * searched; the default 0 leaves theta at exactly 0.
   */
  function estimate(moving, fixed, onProgress, options = {}) {
    const opts = { maxRotation: Math.max(0, Number(options && options.maxRotation) || 0) };
    const w = getWorker();
    const run = w
      ? new Promise((resolve, reject) => {
          const id = ++seq;
          pending.set(id, {
            resolve,
            reject,
            onProgress,
            retry: () => runInline(moving, fixed, onProgress, opts).then(resolve, reject),
          });
          w.postMessage({ id, moving, fixed, opts });
        })
      : runInline(moving, fixed, onProgress, opts);
    return run.then((r) => {
      const valid = [r.s, r.theta, r.tx, r.ty, r.ncc, r.psr].every(Number.isFinite) && r.s > 0 && !r.atEdge;
      const confident = valid && r.ncc >= NCC_MIN && r.psr >= PSR_MIN;
      // Weaker structural evidence can still provide a useful starting point, with a warning.
      const approximate = valid && !confident && r.ncc >= 0.30 && r.psr >= 14;
      return { ...r, confident, approximate };
    });
  }

  function estimateChamfer(moving, fixed, onProgress, options = {}) {
    const opts = { maxRotation: Math.max(0, Number(options && options.maxRotation) || 0), mode: 'chamfer' };
    const w = getWorker();
    const run = w
      ? new Promise((resolve, reject) => {
          const id = ++seq;
          pending.set(id, {
            resolve,
            reject,
            onProgress,
            retry: () => runInline(moving, fixed, onProgress, opts).then(resolve, reject),
          });
          w.postMessage({ id, moving, fixed, opts });
        })
      : runInline(moving, fixed, onProgress, opts);
    return run.then((r) => {
      const valid = [r.s, r.theta, r.tx, r.ty, r.ncc, r.psr].every(Number.isFinite) && r.s > 0.2 && r.s < 5 && !r.atEdge;
      const approximate = valid && r.ncc >= 0.42 && r.psr >= 10;
      return { ...r, confident: false, approximate, method: 'chamfer' };
    });
  }

  DC.Aligner = { rasterize, estimate, estimateChamfer, estimateStructure: estimate, alignCore, chamferCore, NCC_MIN, PSR_MIN };
})();
