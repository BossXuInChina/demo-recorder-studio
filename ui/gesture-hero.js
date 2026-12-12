'use strict';

(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.getElementById('gesture-plate');
  if (!svg) return;

  const el = (tag, attrs = {}) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };

  // Bold architectural pointer arrow pointing straight up (-Y), centered at origin
  const ARROW_D = 'M 0 -58 L 42 34 L 11 23 L 11 58 L -11 58 L -11 23 L -42 34 Z';

  // Original iconic upward-sweeping C-arc, scaled boldly to fill the 680x560 canvas
  const P0 = { x: 118, y: 184 };
  const P1 = { x: 26,  y: 474 };
  const P2 = { x: 408, y: 562 };
  const P3 = { x: 546, y: 116 };

  // Gentle upper return arc from apex (P3) smoothly back to start (P0)
  const R1 = { x: 438, y: 66 };
  const R2 = { x: 224, y: 78 };

  function cubicPoint(a, b, c, d, t) {
    const u = 1 - t;
    const uu = u * u, tt = t * t;
    const uuu = uu * u, ttt = tt * t;
    return {
      x: uuu * a.x + 3 * uu * t * b.x + 3 * u * tt * c.x + ttt * d.x,
      y: uuu * a.y + 3 * uu * t * b.y + 3 * u * tt * c.y + ttt * d.y,
    };
  }

  function cubicTangent(a, b, c, d, t) {
    const u = 1 - t;
    return {
      x: 3 * u * u * (b.x - a.x) + 6 * u * t * (c.x - b.x) + 3 * t * t * (d.x - c.x),
      y: 3 * u * u * (b.y - a.y) + 6 * u * t * (c.y - b.y) + 3 * t * t * (d.y - c.y),
    };
  }

  function angleFromTangent(tan) {
    return Math.atan2(tan.y, tan.x) * (180 / Math.PI) + 90;
  }

  // Shortest signed angular delta in degrees (-180..180)
  function lerpAngle(a, b, k) {
    let diff = ((b - a + 540) % 360) - 180;
    return a + diff * k;
  }

  // Arc-length LUT for optically even wireframe spacing along the signature sweep
  const SAMPLES = 300;
  const lut = [];
  let totalLen = 0;
  let prev = cubicPoint(P0, P1, P2, P3, 0);
  lut.push({ s: 0, t: 0, ...prev });
  for (let i = 1; i <= SAMPLES; i++) {
    const t = i / SAMPLES;
    const pt = cubicPoint(P0, P1, P2, P3, t);
    totalLen += Math.hypot(pt.x - prev.x, pt.y - prev.y);
    lut.push({ s: totalLen, t, ...pt });
    prev = pt;
  }

  function sampleSweep(frac) {
    const clamped = Math.max(0, Math.min(1, frac));
    const target = clamped * totalLen;
    let lo = 0, hi = lut.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (lut[mid].s < target) lo = mid; else hi = mid;
    }
    const a = lut[lo], b = lut[hi];
    const span = b.s - a.s || 1;
    const k = (target - a.s) / span;
    const t = a.t + (b.t - a.t) * k;
    return {
      x: a.x + (b.x - a.x) * k,
      y: a.y + (b.y - a.y) * k,
      angle: angleFromTangent(cubicTangent(P0, P1, P2, P3, t)),
    };
  }

  const GHOST_COUNT = 42;
  const TRAIL_SPAN = 0.96; // Long graceful trail spanning nearly the entire arc
  const START_SAMPLE = sampleSweep(0);
  const APEX_SAMPLE = sampleSweep(1);

  svg.replaceChildren();
  const defs = el('defs');
  const wireGlyph = el('path', {
    id: 'gh-wire',
    d: ARROW_D,
    fill: '#f7f6f1',
    'fill-opacity': '0.90',
    stroke: '#22231f',
    'stroke-width': '1.45',
    'stroke-linejoin': 'round',
    'stroke-linecap': 'round',
  });
  const solidGlyph = el('path', {
    id: 'gh-solid',
    d: ARROW_D,
    fill: '#22231f',
    stroke: '#f7f6f1',
    'stroke-width': '2.8',
    'paint-order': 'stroke fill',
    'stroke-linejoin': 'round',
  });
  defs.append(wireGlyph, solidGlyph);

  // Subtle concentric capture ripple at the apex tip
  const apexRad = (APEX_SAMPLE.angle - 90) * (Math.PI / 180);
  const rippleCenter = {
    x: APEX_SAMPLE.x + Math.cos(apexRad) * 66,
    y: APEX_SAMPLE.y + Math.sin(apexRad) * 66,
  };
  const rippleGroup = el('g', { transform: `translate(${rippleCenter.x.toFixed(1)} ${rippleCenter.y.toFixed(1)})` });
  const ring1 = el('circle', { r: '18', fill: 'none', stroke: '#22231f', 'stroke-width': '1.4', opacity: '0' });
  const ring2 = el('circle', { r: '18', fill: 'none', stroke: '#22231f', 'stroke-width': '1.1', opacity: '0' });
  rippleGroup.append(ring1, ring2);

  const stageGroup = el('g');
  const ghosts = [];
  for (let i = 0; i < GHOST_COUNT; i++) {
    const g = el('g', { opacity: '0' });
    g.append(el('use', { href: '#gh-wire' }));
    stageGroup.append(g);
    ghosts.push(g);
  }
  const head = el('g', { opacity: '1' });
  head.append(el('use', { href: '#gh-solid' }));
  stageGroup.append(head);

  svg.append(defs, rippleGroup, stageGroup);

  const easeOutCubic = p => 1 - Math.pow(1 - p, 3);
  const easeInOutCubic = p => p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;

  function renderTrail(headFrac, trailOpacity) {
    for (let i = 0; i < GHOST_COUNT; i++) {
      // u: 0 = far tail, 1 = closest behind lead arrow
      const u = (i + 1) / (GHOST_COUNT + 1);
      const frac = headFrac - (1 - u) * Math.min(headFrac, TRAIL_SPAN);
      const g = ghosts[i];
      if (headFrac <= 0.015 || frac < 0 || trailOpacity <= 0.002) {
        g.setAttribute('opacity', '0');
        continue;
      }
      const pt = sampleSweep(frac);
      const scale = 0.62 + 0.52 * u;
      // Exponential tail fade so the wireframe trail dissolves cleanly into paper
      const op = Math.pow(u, 2.3) * 0.80 * trailOpacity;
      g.setAttribute('transform', `translate(${pt.x.toFixed(2)} ${pt.y.toFixed(2)}) rotate(${pt.angle.toFixed(2)}) scale(${scale.toFixed(3)})`);
      g.setAttribute('opacity', op.toFixed(3));
    }
  }

  function renderHead(x, y, angle, scale) {
    head.setAttribute('transform', `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${angle.toFixed(2)}) scale(${scale.toFixed(3)})`);
    head.setAttribute('opacity', '1');
  }

  function renderRipple(progress) {
    if (progress > 0 && progress < 1) {
      const r1 = easeOutCubic(progress);
      ring1.setAttribute('r', (14 + r1 * 64).toFixed(1));
      ring1.setAttribute('opacity', ((1 - r1) * 0.38).toFixed(3));

      const p2 = Math.max(0, (progress - 0.16) / 0.84);
      const r2 = easeOutCubic(p2);
      ring2.setAttribute('r', (12 + r2 * 88).toFixed(1));
      ring2.setAttribute('opacity', (p2 > 0 ? (1 - r2) * 0.22 : 0).toFixed(3));
    } else {
      ring1.setAttribute('opacity', '0');
      ring2.setAttribute('opacity', '0');
    }
  }

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  // Cycle phases (4.7s total):
  // 0..2200ms:  Signature sweep along original C-arc, laying down long fading trail
  // 2200..3100: Apex click beat + capture ripple while holding full iconic trail
  // 3100..4350: Trail dissolves gracefully while black pointer glides smoothly back to start
  // 4350..4700: Brief calm breath poised at start (cursor always visible!)
  const SWEEP_END = 2200;
  const APEX_END = 3100;
  const RETURN_END = 4350;
  const CYCLE_MS = 4700;
  let raf = 0;
  let originTime = 0;

  function renderStaticHero() {
    renderTrail(1, 1);
    renderHead(APEX_SAMPLE.x, APEX_SAMPLE.y, APEX_SAMPLE.angle, 1.2);
    ring1.setAttribute('r', '36');
    ring1.setAttribute('opacity', '0.18');
    ring2.setAttribute('r', '58');
    ring2.setAttribute('opacity', '0.09');
  }

  function tick(now) {
    raf = 0;
    if (document.hidden || document.body.dataset.phase !== 'empty' || reduceMotion.matches) {
      if (reduceMotion.matches) renderStaticHero();
      return;
    }
    if (!originTime) originTime = now - 1300; // Open mid-sweep so first paint is expressive
    const elapsed = (now - originTime) % CYCLE_MS;

    if (elapsed < SWEEP_END) {
      const p = elapsed / SWEEP_END;
      const headFrac = easeOutCubic(p);
      const pt = sampleSweep(headFrac);
      const scale = 0.88 + 0.32 * headFrac;
      renderTrail(headFrac, 1);
      renderHead(pt.x, pt.y, pt.angle, scale);
      renderRipple(0);
    } else if (elapsed < APEX_END) {
      const p = (elapsed - SWEEP_END) / (APEX_END - SWEEP_END);
      const press = p < 0.18 ? 1 - 0.07 * Math.sin((p / 0.18) * Math.PI) : 1;
      renderTrail(1, 1);
      renderHead(APEX_SAMPLE.x, APEX_SAMPLE.y, APEX_SAMPLE.angle, 1.2 * press);
      renderRipple(Math.min(1, p / 0.92));
    } else if (elapsed < RETURN_END) {
      const p = (elapsed - APEX_END) / (RETURN_END - APEX_END);
      const k = easeInOutCubic(p);
      // Trail dissolves smoothly over the first 55% of the return glide
      const trailFade = Math.max(0, 1 - easeOutCubic(Math.min(1, p / 0.55)));
      renderTrail(1, trailFade);
      // Black pointer stays 100% visible, gliding gracefully back to start position
      const pos = cubicPoint(P3, R1, R2, P0, k);
      const angle = lerpAngle(APEX_SAMPLE.angle, START_SAMPLE.angle, k);
      const scale = 1.2 - 0.32 * k;
      renderHead(pos.x, pos.y, angle, scale);
      renderRipple(0);
    } else {
      // Poised at start position, always visible, ready for the next sweep
      renderTrail(0, 0);
      renderHead(START_SAMPLE.x, START_SAMPLE.y, START_SAMPLE.angle, 0.88);
      renderRipple(0);
    }

    raf = requestAnimationFrame(tick);
  }

  function sync() {
    const active = !document.hidden && document.body.dataset.phase === 'empty';
    if (reduceMotion.matches) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      renderStaticHero();
      return;
    }
    if (active && !raf) {
      raf = requestAnimationFrame(tick);
    } else if (!active && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ['data-phase'] });
  document.addEventListener('visibilitychange', sync);
  reduceMotion.addEventListener?.('change', sync);
  sync();
})();
