/* ZoteRoute — a map of a Zotero library.
 * Canvas map (UMAP layouts + citation threads) that can fold into a
 * Connected-Papers-style force graph around any paper. Plain D3, no build.
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ utils
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const fmt = d3.format(',');
  const DPR = Math.min(window.devicePixelRatio || 1, 2);
  const REDUCE = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lerp = (a, b, t) => a + (b - a) * t;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const ease = d3.easeCubicInOut;

  // ------------------------------------------------------------------ state
  let D, P, G, R, N;
  let NODES = [];
  let citedBy = [];
  let hay = [];
  let yearColor, citeColor, Y0, Y1;

  const S = {
    layout: 'xy', color: 'grove', links: 'cite',
    hover: null, selected: null,
    focus: null,            // {type:'grove'|'region', id}
    legendHover: null,      // grove id while hovering legend
    years: null,            // [a,b] brush filter
    play: null,             // {t0, year}
    collection: '',
    hits: null,             // Set of ids from search
    ghost: null,            // external paper placed on the map
    mode: 'map', gt: 0, gtTarget: 0,
    graph: null, sim: null, history: [], savedZoom: null,
    morph: null, colorT: 1, colorT0: 0,
    contours: null, territories: null, contourA: 0,
    centers: null, labelsA: 0, introAt: 0,
  };

  const stage = $('#stage');
  const canvas = $('#map-canvas');
  const mainCtx = canvas.getContext('2d');
  let ctx = mainCtx;                       // swapped to the offscreen layers while they are redrawn
  const layerUnder = document.createElement('canvas'), layerOver = document.createElement('canvas');
  const underCtx = layerUnder.getContext('2d'), overCtx = layerOver.getContext('2d');
  let dirty = true, lastDraw = 0, mapVisible = true;
  // cursor lens, district glow and short-lived effects
  const M = { x: -1e4, y: -1e4, cx: -1e4, cy: -1e4, over: false, mouse: true, drag: false, L: 0 };
  const FX = [];          // {kind: 'ripple' | 'burst' | 'shock', id, t0, dur}
  let gGlow = [];         // per district, 0..1, while the cursor passes over it
  const WAVE = 0.8;       // px per ms: how fast a hover wave runs out along the citation threads
  const tip = $('#tooltip');
  const panel = $('#panel');
  let W = 0, H = 0, SCALE = 1, CX = 0, CY = 0, T0 = 0;
  let TOP = 60;        // canvas space hidden under the floating toolbar
  let SZ = 1;          // stops and labels grow a little on big screens
  const BOX = {};      // bounding box of each layout
  let zt = d3.zoomIdentity;
  const zoom = d3.zoom()
    .scaleExtent([0.5, 18])
    .clickDistance(5)
    .on('zoom', e => { zt = e.transform; if (/move/.test(e.sourceEvent?.type || '')) M.drag = true; hideTip(); kick(); })
    .on('end', () => { M.drag = false; kick(); });

  // A plain scroll over the map scrolls the page (the map is nearly a screen tall, so it would
  // otherwise swallow the page). Pinch, Cmd/Ctrl + scroll, or scrolling after clicking into the map zooms.
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  let engaged = false, hintTimer = null;
  zoom.filter(e => {
    if (e.type === 'wheel') {
      if (e.ctrlKey || e.metaKey || engaged) return true;
      zoomHint();
      return false;
    }
    return !e.ctrlKey && !e.button;
  });
  function zoomHint() {
    const el = $('#zoom-hint');
    el.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => el.classList.remove('show'), 1300);
  }
  function wireWheel() {
    $('#zoom-hint').textContent = MAC ? 'Pinch, or hold \u2318 and scroll, to zoom the map' : 'Pinch, or hold Ctrl and scroll, to zoom the map';
    $$('[data-mod]').forEach(el => el.textContent = MAC ? '\u2318' : 'Ctrl');
    canvas.addEventListener('pointerdown', () => { engaged = true; $('#zoom-hint').classList.remove('show'); });
    canvas.addEventListener('pointerleave', () => { engaged = false; });
    // Safari reports trackpad pinches as gesture events rather than ctrl + wheel
    let gs = 1;
    canvas.addEventListener('gesturestart', e => { e.preventDefault(); gs = 1; });
    canvas.addEventListener('gesturechange', e => {
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      zoom.scaleBy(d3.select(canvas), e.scale / gs, [e.clientX - r.left, e.clientY - r.top]);
      gs = e.scale;
    });
    canvas.addEventListener('gestureend', e => e.preventDefault());
  }

  // ------------------------------------------------------------------ boot
  fetch('data/library.json').then(r => r.json()).then(init).catch(err => {
    stage.innerHTML = `<p style="padding:40px;color:#151a2d">Could not load data/library.json — run <code>python pipeline/run.py</code> first, and serve the docs/ folder over http.<br><small>${esc(err)}</small></p>`;
  });

  function init(data) {
    D = data; P = data.papers; G = data.groves; R = data.regions; N = P.length;
    citedBy = P.map(() => []);
    P.forEach(p => p.cit.forEach(j => citedBy[j].push(p.id)));
    hay = P.map(p => [p.t, p.a.join(' '), p.kw.join(' '), p.v, p.y, G[p.g].name, p.topic].join(' ').toLowerCase());

    buildColors();
    $$('[data-owner]').forEach(el => el.textContent = D.meta.owner || 'my');
    const built = new Date(D.meta.built + 'T12:00:00').toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    $$('[data-built]').forEach(el => el.textContent = `mapped ${built}`);
    $$('[data-built-foot]').forEach(el => el.textContent = `Built ${built} from ${fmt(N)} papers`);

    NODES = P.map(p => ({
      id: p.id, p,
      x: 0, y: 0, fx: 0, fy: 0, tx: p.xy[0], ty: p.xy[1], delay: 0,
      a: 0, ta: 1, rs: 0, trs: 1,
      r: 2.3 + 1.05 * Math.sqrt(Math.log1p(p.c)) + 0.32 * Math.sqrt(p.inLib),
      gr: 6 + 2.6 * Math.sqrt(Math.log1p(p.c)),
      col: G[p.g].color, colFrom: G[p.g].color, colTo: G[p.g].color,
      gx: 0, gy: 0, inGraph: false, sx: 0, sy: 0, born: 0,
      bx: 0, by: 0, ox: 0, oy: 0, vx: 0, vy: 0, ls: 1, vs: 0, lit: -1,
    }));

    gGlow = G.map(() => 0);
    renderStats();
    buildToolbar();
    buildTimeline();
    renderOverview();
    buildGroveCards();
    buildChord();
    buildExternal('#foundation-list', D.foundations, 'cited by', 'of your papers');
    buildExternal('#frontier-list', D.frontier, 'cites', 'of your papers');
    buildBridges();
    wireNav();
    wireReveal();

    resize();
    new ResizeObserver(() => { resize(); kick(); }).observe(stage);
    d3.select(canvas).call(zoom).on('dblclick.zoom', null);
    wireWheel();
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerleave', () => { M.over = false; S.areaGrove = null; setHover(null); kick(); });
    canvas.addEventListener('click', onClick);
    canvas.addEventListener('dblclick', onDblClick);
    window.addEventListener('keydown', onKey);
    new IntersectionObserver(([e]) => { mapVisible = e.isIntersecting; if (mapVisible) kick(); }).observe(canvas);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });

    intro();
    document.fonts?.ready.then(() => kick());   // redraw canvas labels once the web fonts arrive
  }

  // ------------------------------------------------------------------ colour
  function buildColors() {
    // each region has one base colour (names.json); its districts fan out around it in hue and lightness
    R.forEach((r, i) => {
      const base = d3.hcl(r.color || d3.hcl(r.hue ?? i * 60, 60, 60).formatHex());
      const k = r.groves.length;
      const step = k > 3 ? 8 : 11;
      r.groves.forEach((g, j) => {
        const h = base.h + (j - (k - 1) / 2) * step;
        const L = k === 1 ? base.l : clamp(base.l + (j % 2 ? 7 : -7), 36, 74);
        G[g].color = d3.hcl(h, base.c, L).formatHex();
        G[g].ink = d3.hcl(h, Math.min(base.c, 60), Math.min(42, base.l - 14)).formatHex();
        G[g].label = G[g].ink;
      });
      r.color = base.formatHex();
      r.ink = d3.hcl(base.h, Math.min(base.c, 58), Math.min(40, base.l - 16)).formatHex();
    });
    const stops = R.map((r, i) => `${r.color} ${(i / R.length * 100).toFixed(2)}% ${((i + 1) / R.length * 100).toFixed(2)}%`);
    document.documentElement.style.setProperty('--route', `linear-gradient(90deg, ${stops.join(', ')})`);
    const years = P.map(p => p.y).filter(Boolean).sort(d3.ascending);
    Y0 = years[0]; Y1 = years[years.length - 1];
    T0 = Math.max(Y0, Math.floor(d3.quantile(years, 0.025) / 5) * 5);   // timeline start; older papers pile into the first bar
    const lo = d3.quantile(years, 0.04);
    yearColor = d3.scaleSequential(d3.interpolateRgbBasis(['#aabde2', '#7397da', '#4471cc', '#2a4ca4', '#172b6b'])).domain([lo, Y1]).clamp(true);
    const cmax = Math.log1p(d3.max(P, p => p.c));
    citeColor = d3.scaleSequential(d3.interpolateRgbBasis(['#f1b45e', '#e7853b', '#cc5843', '#953462', '#521b5a'])).domain([0, cmax]);
    const bar = $('#ly-bar');
    bar.style.background = `linear-gradient(90deg, ${d3.range(0, 1.01, 0.1).map(t => yearColor(lerp(lo, Y1, t))).join(',')})`;
  }

  function colorOf(p) {
    if (S.color === 'year') {
      const sc = S.graphYear && NODES[p.id].inGraph ? S.graphYear : yearColor;
      return p.y ? sc(p.y) : '#b8bdcb';
    }
    if (S.color === 'cites') return citeColor(Math.log1p(p.c));
    return G[p.g].color;
  }

  function setColorMode(mode) {
    S.color = mode;
    NODES.forEach(n => { n.colFrom = n.col; n.colTo = colorOf(n.p); });
    S.colorT0 = performance.now(); S.colorT = 0;
    const ly = $('#legend-year');
    ly.classList.toggle('show', mode !== 'grove');
    if (mode === 'year') {
      const [a, b] = (S.graphYear || yearColor).domain();
      $('#ly-a').textContent = S.graphYear ? a : 'older'; $('#ly-b').textContent = S.graphYear ? b : 'newer';
      $('#ly-bar').style.background = `linear-gradient(90deg, ${d3.range(0, 1.01, 0.1).map(t => yearColor(lerp(yearColor.domain()[0], Y1, t))).join(',')})`;
    }
    if (mode === 'cites') { $('#ly-a').textContent = 'few citations'; $('#ly-b').textContent = 'many'; $('#ly-bar').style.background = `linear-gradient(90deg, ${d3.range(0, 1.01, 0.1).map(t => citeColor(t * citeColor.domain()[1])).join(',')})`; }
    kick();
  }

  // ------------------------------------------------------------------ geometry
  function resize() {
    const rect = canvas.getBoundingClientRect();
    W = rect.width; H = rect.height;
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    if (S.mode !== 'graph') {   // the graph hides most of the toolbar, so measure it on the map only
      const tb = $('.stage-toolbar');
      TOP = Math.max(48, tb.offsetTop + tb.offsetHeight + 8);
    }
    S.fitTo = fitFor(S.layout);
    if (!S.morph || !S.fitFrom) setFit(S.fitTo);
  }

  // scale and centre that make one layout fill the canvas below the toolbar
  function fitFor(layout) {
    if (!BOX[layout]) {
      const xs = P.map(p => p[layout][0]), ys = P.map(p => p[layout][1]);
      BOX[layout] = [d3.min(xs), d3.max(xs), d3.min(ys), d3.max(ys)];
    }
    const [x0, x1, y0, y1] = BOX[layout];
    const side = W < 640 ? 26 : 40, bottom = 18;
    const s = Math.min((W - 2 * side) / (x1 - x0), (H - TOP - bottom) / (y1 - y0));
    return { s, cx: W / 2 - s * (x0 + x1) / 2, cy: TOP + (H - TOP - bottom) / 2 - s * (y0 + y1) / 2 };
  }
  function setFit(f) {
    SCALE = f.s; CX = f.cx; CY = f.cy;
    SZ = clamp(Math.sqrt(SCALE / 300), 1, 1.35);
  }
  const toSX = wx => zt.k * (CX + wx * SCALE) + zt.x;
  const toSY = wy => zt.k * (CY + wy * SCALE) + zt.y;

  function worldPos(n) {
    if (S.gt > 0.001 && n.inGraph) return [lerp(n.x, n.gx, S.gt), lerp(n.y, n.gy, S.gt)];
    return [n.x, n.y];
  }

  // ------------------------------------------------------------------ animation
  let raf = null;
  function kick() { dirty = true; if (!raf) raf = requestAnimationFrame(frame); }
  function frame(now) {
    raf = null;
    const busy = step(now);
    const full = busy || dirty;
    dirty = false;
    const amb = ambientOn();
    if (full) { draw(now, true); lastDraw = now; }
    else if (amb && now - lastDraw > 33) { draw(now, false); lastDraw = now; }   // ~30 fps is plenty for the traffic
    if (busy) kick();
    else if (amb) raf = requestAnimationFrame(frame);
  }
  // little cars running along every citation route while the map is idle
  function ambientOn() {
    return !REDUCE && mapVisible && !document.hidden && S.links === 'cite' && S.mode === 'map' && S.gt < 0.01
      && !S.morph && !S.play && S.contourA >= 1;
  }

  function intro() {
    const t0 = performance.now();
    NODES.forEach(n => {
      const ang = Math.random() * Math.PI * 2, rad = Math.random() * 0.05;
      n.x = n.fx = Math.cos(ang) * rad; n.y = n.fy = Math.sin(ang) * rad;
      n.tx = n.p.xy[0]; n.ty = n.p.xy[1];
      n.delay = REDUCE ? 0 : Math.hypot(n.tx, n.ty) * 650 + Math.random() * 250;
      n.a = 0; n.rs = 0;
    });
    S.morph = { t0, dur: REDUCE ? 1 : 1500 };
    S.introAt = t0;
    kick();
  }

  function morphTo(layout) {
    S.layout = layout;
    const t0 = performance.now();
    NODES.forEach(n => {
      n.fx = n.x; n.fy = n.y;
      const xy = n.p[layout]; n.tx = xy[0]; n.ty = xy[1];
      n.delay = REDUCE ? 0 : (n.x + 1) * 180 + Math.random() * 80;
    });
    S.fitFrom = { s: SCALE, cx: CX, cy: CY };
    S.fitTo = fitFor(layout);
    S.morph = { t0, dur: REDUCE ? 1 : 1300 };
    kick();
  }

  function step(now) {
    let busy = false;
    if (S.morph) {
      let done = true;
      for (const n of NODES) {
        const t = clamp((now - S.morph.t0 - n.delay) / S.morph.dur, 0, 1);
        if (t < 1) done = false;
        const e = ease(t);
        n.x = lerp(n.fx, n.tx, e); n.y = lerp(n.fy, n.ty, e);
      }
      S.contourA = Math.max(0, S.contourA - 0.08);
      S.centers = null;
      if (S.fitFrom && S.fitTo) {
        const f = ease(clamp((now - S.morph.t0) / (S.morph.dur + 300), 0, 1));
        setFit({ s: lerp(S.fitFrom.s, S.fitTo.s, f), cx: lerp(S.fitFrom.cx, S.fitTo.cx, f), cy: lerp(S.fitFrom.cy, S.fitTo.cy, f) });
      }
      if (done) { S.morph = null; if (S.fitTo) setFit(S.fitTo); S.fitFrom = null; computeContours(); }
      busy = true;
    } else if (S.contours && S.contourA < 1) {
      S.contourA = Math.min(1, S.contourA + 0.04); busy = true;
    }

    if (S.colorT < 1) {
      S.colorT = clamp((now - S.colorT0) / 650, 0, 1);
      const e = ease(S.colorT);
      for (const n of NODES) n.col = d3.interpolateRgb(n.colFrom, n.colTo)(e);
      busy = true;
    }

    if (Math.abs(S.gt - S.gtTarget) > 0.001) {
      S.gt += (S.gtTarget - S.gt) * 0.1; busy = true;
    } else if (S.gt !== S.gtTarget) {
      S.gt = S.gtTarget;
      if (S.gt === 0) finishExitGraph();
    }

    if (S.play) { advancePlay(now); busy = true; }

    const la = now - S.introAt > 1300 ? 1 : 0;
    if (Math.abs(S.labelsA - la) > 0.01) { S.labelsA += (la - S.labelsA) * 0.08; busy = true; }

    // a new paper in focus sends a wave out along its citation threads
    const fid = S.mode === 'map' ? (S.hover ?? S.selected) : null;
    if (fid !== S.waveId) {
      const back = fid != null && fid === S.selected && S.hover == null;   // returning to the selected paper: no new wave
      S.waveId = fid; S.waveAt = back || REDUCE ? now - 1e4 : now;
      if (fid != null && !back && !REDUCE) FX.push({ kind: 'ripple', id: fid, t0: now, dur: 700 });
    }
    if (S.waveId != null && now - S.waveAt < 1800) busy = true;

    computeTargets(now);
    for (const n of NODES) {
      const da = n.ta - n.a, dr = n.trs - n.rs;
      if (Math.abs(da) > 0.004 || Math.abs(dr) > 0.004) busy = true;
      n.a += da * 0.16; n.rs += dr * 0.18;
    }
    if (updateLens()) busy = true;
    if (updateGlow()) busy = true;
    if (FX.length) { for (let i = FX.length - 1; i >= 0; i--) if (now - FX[i].t0 > FX[i].dur) FX.splice(i, 1); busy = true; }
    if (now - S.introAt < 4200) busy = true;   // routes are still drawing themselves in

    if (S.sim && S.sim.alpha() > S.sim.alphaMin()) busy = true;
    if (S.ghost) busy = true;
    if ((S.hover != null || S.selected != null) && S.links === 'cite') busy = true;
    if (S.mode === 'graph') busy = true;
    return busy;
  }

  // Fisheye lens that follows the cursor: papers part around it and swell, on springs so they wobble
  // into place. It locks onto the hovered paper so that paper stays put under the pointer.
  function updateLens() {
    const want = !REDUCE && M.over && M.mouse && !M.drag && S.mode === 'map' && S.gt < 0.01 && mapVisible ? 1 : 0;
    M.L += (want - M.L) * 0.12;
    if (Math.abs(want - M.L) < 0.003) M.L = want;
    let tx = M.x, ty = M.y;
    if (S.hover != null && S.mode === 'map') { const h = NODES[S.hover]; tx = h.bx; ty = h.by; }
    if (M.cx < -1e3) { M.cx = tx; M.cy = ty; }
    M.cx += (tx - M.cx) * 0.35; M.cy += (ty - M.cy) * 0.35;
    const L = M.L, RL = 125 * SZ, K = 1.7;
    let moving = L !== want;
    for (const n of NODES) {
      const [wx, wy] = worldPos(n);
      n.bx = toSX(wx); n.by = toSY(wy);
      let gx = 0, gy = 0, gs = 1;
      if (L > 0.003 && n.a > 0.02) {
        const dx = n.bx - M.cx, dy = n.by - M.cy;
        if (dx < RL && dx > -RL && dy < RL && dy > -RL) {
          const d = Math.hypot(dx, dy);
          if (d < RL) {
            const u = d / RL;
            const push = ((K + 1) * u / (K * u + 1) - u) * RL * L;
            if (d > 0.01) { gx = dx / d * push; gy = dy / d * push; }
            gs = 1 + 0.55 * L * (1 - u) * (1 - u);
          }
        }
      }
      n.vx = (n.vx + (gx - n.ox) * 0.14) * 0.74; n.ox += n.vx;
      n.vy = (n.vy + (gy - n.oy) * 0.14) * 0.74; n.oy += n.vy;
      n.vs = (n.vs + (gs - n.ls) * 0.16) * 0.72; n.ls += n.vs;
      if (!moving && (Math.abs(n.vx) + Math.abs(n.vy) > 0.03 || Math.abs(gx - n.ox) + Math.abs(gy - n.oy) > 0.1 || Math.abs(gs - n.ls) > 0.004)) moving = true;
      n.sx = n.bx + n.ox; n.sy = n.by + n.oy;
    }
    return moving;
  }

  // the district under the cursor brightens; it fades back once the cursor moves on
  function updateGlow() {
    let moving = false;
    const target = S.mode === 'map' && S.gt < 0.01 ? S.areaGrove : null;
    for (let g = 0; g < gGlow.length; g++) {
      const t = g === target ? 1 : 0;
      const d = t - gGlow[g];
      if (Math.abs(d) > 0.004) { gGlow[g] += d * (t ? 0.14 : 0.07); moving = true; } else gGlow[g] = t;
    }
    return moving;
  }

  // has the focus wave reached this paper yet?
  function waveDelay(n) {
    const F = NODES[S.waveId];
    return F ? Math.hypot(n.bx - F.bx, n.by - F.by) / WAVE : 0;
  }

  // what each node should look like right now
  function activeSet() {
    // returns null when nothing filters, else a function id -> bool
    const fs = [];
    if (S.years) fs.push(p => { if (!p.y) return true; const y = Math.max(p.y, T0); return y >= S.years[0] && y <= S.years[1]; });
    if (S.collection !== '') { const c = +S.collection; fs.push(p => p.col.includes(c)); }
    if (S.hits) fs.push(p => S.hits.has(p.id));
    if (S.focus) fs.push(S.focus.type === 'grove' ? p => p.g === S.focus.id : p => p.r === S.focus.id);
    if (S.ghost) { const L = new Set(S.ghost.links); fs.push(p => L.has(p.id)); }
    if (!fs.length) return null;
    return p => fs.every(f => f(p));
  }

  function emphasisSet() {
    const id = S.hover ?? S.selected;
    if (id == null || S.mode === 'graph') return null;
    const s = new Set([id]);
    if (S.links === 'sim') P[id].nb.slice(0, 8).forEach(([j]) => s.add(j));
    else { P[id].cit.forEach(j => s.add(j)); citedBy[id].forEach(j => s.add(j)); }
    return s;
  }

  function computeTargets(now) {
    const act = activeSet();
    const emph = emphasisSet();
    const lg = S.legendHover;
    const playYear = S.play ? S.play.year : null;
    for (const n of NODES) {
      const p = n.p;
      let a = 1, rs = 1;
      if (S.mode === 'graph' || S.gt > 0.01) {
        if (!n.inGraph) { a = 0.035 * (1 - S.gt) + 0.03; rs = 0.7; }
      } else {
        if (act && !act(p)) { a = 0.1; rs = 0.7; }
        if (lg != null && p.g !== lg) { a = Math.min(a, 0.16); }
        if (emph) {
          const isF = p.id === (S.hover ?? S.selected);
          if (emph.has(p.id) && (isF || now - S.waveAt >= waveDelay(n))) {
            a = Math.max(a, 1); rs = isF ? (M.L > 0.5 ? 1.3 : 1.7) : 1.3;
            if (!isF && n.lit !== S.waveAt) {
              n.lit = S.waveAt;
              if (now - S.waveAt < 1800 && !REDUCE) FX.push({ kind: 'burst', id: p.id, t0: now, dur: 520 });
            }
          }
          else a *= 0.3;
        }
      }
      if (playYear != null && p.y && p.y > playYear) { a = 0; rs = 0; }
      if (now - S.introAt < 3000 && S.morph) {
        const t = clamp((now - S.morph.t0 - n.delay) / 400, 0, 1);
        a *= t; rs *= t;
      }
      n.ta = a; n.trs = rs;
    }
  }

  // ------------------------------------------------------------------ contours
  function computeContours() {
    const k = 430, off = 1.2, size = Math.ceil(k * 2 * off);
    const pts = NODES.map(n => [(n.x + off) * k, (n.y + off) * k]);
    S.cgrid = { k, off };
    const geo = d3.geoPath();
    const toPath = c => new Path2D(geo(c) || '');
    S.contours = d3.contourDensity().x(d => d[0]).y(d => d[1]).size([size, size]).bandwidth(26).thresholds(13)(pts).map(toPath);
    S.territories = G.map(g => {
      const gpts = pts.filter((_, i) => P[i].g === g.id);
      const cs = d3.contourDensity().x(d => d[0]).y(d => d[1]).size([size, size]).bandwidth(17).thresholds(8)(gpts);
      if (!cs.length) return null;
      // every density level becomes a faint wash; stacked, they shade like watercolour toward the district's core
      return { wash: cs.map(toPath), edge: toPath(cs[Math.min(1, cs.length - 1)]) };
    });
    S.contourA = 0;
    S.centers = null;
  }

  function groupCenters() {
    if (S.centers) return S.centers;
    const med = arr => d3.median(arr);
    const gc = G.map(g => {
      const ms = NODES.filter(n => n.p.g === g.id);
      return [med(ms.map(n => n.x)), med(ms.map(n => n.y))];
    });
    const rc = R.map(r => {
      const ms = NODES.filter(n => n.p.r === r.id);
      return [med(ms.map(n => n.x)), med(ms.map(n => n.y))];
    });
    S.centers = { gc, rc };
    return S.centers;
  }

  // ------------------------------------------------------------------ drawing
  // Two cached layers: everything under the traffic (terrain, routes) and everything over it (stops, labels).
  // Idle frames only re-composite them around the moving cars, so the map can stay alive for almost nothing.
  function draw(now, full) {
    const cw = canvas.width, ch = canvas.height;
    if (full) {
      for (const L of [layerUnder, layerOver]) if (L.width !== cw || L.height !== ch) { L.width = cw; L.height = ch; }
      ctx = underCtx;
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.clearRect(0, 0, W, H);
      drawTerrain();
      drawEdges(now);
      ctx = overCtx;
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.clearRect(0, 0, W, H);
      drawNodes(now);
      drawFX(now);
      drawLens();
      drawLabels(now);
      if (S.ghost) drawGhost(now);
      ctx = mainCtx;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(layerUnder, 0, 0);
    if (ambientOn()) { ctx.setTransform(DPR, 0, 0, DPR, 0, 0); drawTraffic(now); ctx.setTransform(1, 0, 0, 1, 0, 0); }
    ctx.drawImage(layerOver, 0, 0);
  }

  // topographic contours + watercolour district territories
  function drawTerrain() {
    const mapA = 1 - S.gt;
    if (!S.contours || S.contourA <= 0 || mapA <= 0.02) return;
    const { k, off } = S.cgrid;
    const a = zt.k * SCALE / k;
    ctx.save();
    ctx.setTransform(DPR * a, 0, 0, DPR * a, DPR * (zt.k * (CX - off * SCALE) + zt.x), DPR * (zt.k * (CY - off * SCALE) + zt.y));
    ctx.globalCompositeOperation = 'multiply';
    S.territories.forEach((t, g) => {
      if (!t) return;
      const on = (S.focus?.type === 'grove' && S.focus.id === g) || S.legendHover === g || (S.focus?.type === 'region' && G[g].region === S.focus.id);
      const dim = (S.legendHover != null && !on) || (S.focus && !on);
      const gl = gGlow[g] || 0;
      ctx.fillStyle = hexA(G[g].color, ((on ? 0.085 : dim ? 0.01 : 0.042) + 0.05 * gl) * S.contourA * mapA);
      for (const w of t.wash) ctx.fill(w);
      ctx.setLineDash([3 / a, 4 / a]);
      ctx.strokeStyle = hexA(G[g].ink, ((on ? 0.7 : dim ? 0.04 : 0.13) + 0.4 * gl) * S.contourA * mapA);
      ctx.lineWidth = (on ? 1.4 : 1) / a;
      ctx.stroke(t.edge);
      ctx.setLineDash([]);
    });
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineWidth = 1 / a;
    S.contours.forEach((c, i) => {
      ctx.strokeStyle = `rgba(52, 62, 96, ${(0.04 + i * 0.006) * S.contourA * mapA})`;
      ctx.stroke(c);
    });
    ctx.restore();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }

  function drawTraffic(now) {
    const secs = now / 1000;
    const dim = (S.hover ?? S.selected) != null || S.legendHover != null || S.focus ? 0.3 : 1;
    const rad = 1.15 * Math.pow(zt.k, 0.3) * SZ;
    const byCol = new Map();
    for (const n of NODES) {
      if (n.a < 0.3) continue;
      for (const j of n.p.cit) {
        const m = NODES[j];
        if (m.a < 0.3) continue;
        if ((n.sx < 0 && m.sx < 0) || (n.sx > W && m.sx > W) || (n.sy < 0 && m.sy < 0) || (n.sy > H && m.sy > H)) continue;
        const lw = Math.hypot(m.x - n.x, m.y - n.y) * SCALE;   // unzoomed length, so speed holds steady while zooming
        if (lw < 14) continue;
        const h = ((n.id * 92821 + j * 68917) % 1000) / 1000;
        const t = (secs * (14 + 10 * h) / lw + h) % 1;
        const [qx, qy] = curve(n.sx, n.sy, m.sx, m.sy);
        const u = 1 - t;
        const x = u * u * n.sx + 2 * u * t * qx + t * t * m.sx;
        const y = u * u * n.sy + 2 * u * t * qy + t * t * m.sy;
        const a = Math.min(n.a, m.a) * dim;
        const key = a > 0.6 ? n.col : null;
        if (!key) continue;
        if (!byCol.has(key)) byCol.set(key, []);
        byCol.get(key).push(x, y);
      }
    }
    byCol.forEach((xy, col) => {
      ctx.beginPath();
      for (let i = 0; i < xy.length; i += 2) { ctx.moveTo(xy[i] + rad, xy[i + 1]); ctx.arc(xy[i], xy[i + 1], rad, 0, Math.PI * 2); }
      ctx.fillStyle = hexA(col, 0.72 * dim);
      ctx.fill();
    });
  }

  function hexA(hex, a) {
    const c = d3.color(hex); c.opacity = clamp(a, 0, 1); return c + '';
  }

  function curve(x1, y1, x2, y2, bend = 0.16) {
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    const dx = x2 - x1, dy = y2 - y1;
    return [mx - dy * bend, my + dx * bend];
  }

  function drawEdges(now) {
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    const focusId = S.hover ?? S.selected;

    if (S.mode === 'graph' || S.gt > 0.01) {
      drawGraphEdges(now);
      ctx.restore();
      return;
    }

    if (S.links === 'cite') {
      // ambient threads, batched by colour
      const byCol = new Map();
      for (const n of NODES) {
        if (n.a < 0.05) continue;
        for (const j of n.p.cit) {
          const m = NODES[j];
          if (m.a < 0.05) continue;
          const key = n.col;
          if (!byCol.has(key)) byCol.set(key, []);
          byCol.get(key).push(n, m);
        }
      }
      const base = focusId != null ? 0.035 : 0.11;
      const since = now - S.introAt, growing = since < 4200 && !REDUCE;
      ctx.lineWidth = 0.7;
      byCol.forEach((arr, col) => {
        ctx.beginPath();
        for (let i = 0; i < arr.length; i += 2) {
          const n = arr[i], m = arr[i + 1];
          const [qx, qy] = curve(n.sx, n.sy, m.sx, m.sy);
          if (growing) {
            const h = ((n.id * 92821 + m.id * 68917) % 1000) / 1000;
            const r = clamp((since - n.delay - 1350 - h * 450) / 750, 0, 1);
            if (r <= 0) continue;
            if (r < 1) {
              const u = 1 - r;
              ctx.moveTo(n.sx, n.sy);
              ctx.quadraticCurveTo(lerp(n.sx, qx, r), lerp(n.sy, qy, r), u * u * n.sx + 2 * u * r * qx + r * r * m.sx, u * u * n.sy + 2 * u * r * qy + r * r * m.sy);
              continue;
            }
          }
          ctx.moveTo(n.sx, n.sy); ctx.quadraticCurveTo(qx, qy, m.sx, m.sy);
        }
        ctx.strokeStyle = hexA(col, base * Math.min(1, arr.reduce((s, n) => s + n.a, 0) / arr.length));
        ctx.stroke();
      });
      if (focusId != null) drawFocusThreads(focusId, now);
    } else if (S.links === 'sim') {
      ctx.lineWidth = 0.8;
      const byCol = new Map();
      for (const n of NODES) {
        if (n.a < 0.05) continue;
        for (const [j] of n.p.nb.slice(0, 3)) {
          const m = NODES[j];
          if (m.a < 0.05) continue;
          if (!byCol.has(n.col)) byCol.set(n.col, []);
          byCol.get(n.col).push(n, m);
        }
      }
      byCol.forEach((arr, col) => {
        ctx.beginPath();
        for (let i = 0; i < arr.length; i += 2) { ctx.moveTo(arr[i].sx, arr[i].sy); ctx.lineTo(arr[i + 1].sx, arr[i + 1].sy); }
        ctx.strokeStyle = hexA(col, focusId != null ? 0.04 : 0.14);
        ctx.stroke();
      });
      if (focusId != null) {
        const n = NODES[focusId];
        n.p.nb.slice(0, 8).forEach(([j, s], k) => {
          const m = NODES[j];
          ctx.beginPath(); ctx.moveTo(n.sx, n.sy); ctx.lineTo(m.sx, m.sy);
          ctx.strokeStyle = hexA(m.col, 0.75 - k * 0.06); ctx.lineWidth = 1.4; ctx.stroke();
        });
      }
    }
    ctx.restore();
  }

  function drawFocusThreads(id, now) {
    const n = NODES[id];
    const all = [];
    n.p.cit.forEach(j => all.push([n, NODES[j], n.col]));          // it cites
    citedBy[id].forEach(j => all.push([NODES[j], n, NODES[j].col])); // cited by
    const since = id === S.waveId ? now - S.waveAt : 1e9;
    const draws = [];
    ctx.lineWidth = 1.4 * Math.sqrt(SZ);
    for (const [a, b, col] of all) {
      const [qx, qy] = curve(a.sx, a.sy, b.sx, b.sy);
      const o = a === n ? b : a;
      const r = clamp(since * WAVE / Math.max(1, Math.hypot(o.bx - n.bx, o.by - n.by)), 0, 1);
      if (r <= 0) continue;
      ctx.beginPath();
      if (r >= 1) {
        ctx.moveTo(a.sx, a.sy); ctx.quadraticCurveTo(qx, qy, b.sx, b.sy);
        draws.push([a, b, col]);
      } else {
        // the same curve, traced from the focused paper outward and cut at r
        const [x0, y0, x2, y2] = a === n ? [a.sx, a.sy, b.sx, b.sy] : [b.sx, b.sy, a.sx, a.sy];
        const u = 1 - r;
        const ex = u * u * x0 + 2 * u * r * qx + r * r * x2, ey = u * u * y0 + 2 * u * r * qy + r * r * y2;
        ctx.moveTo(x0, y0); ctx.quadraticCurveTo(lerp(x0, qx, r), lerp(y0, qy, r), ex, ey);
        ctx.strokeStyle = hexA(col, 0.75); ctx.stroke();
        ctx.beginPath(); ctx.arc(ex, ey, 2.6 * Math.sqrt(SZ), 0, Math.PI * 2);
        ctx.fillStyle = hexA(col, 0.95); ctx.fill();
        continue;
      }
      ctx.strokeStyle = hexA(col, 0.7); ctx.stroke();
    }
    // dots flowing from citing paper to cited paper
    if (!REDUCE) {
      for (const [a, b, col] of draws) {
        const [qx, qy] = curve(a.sx, a.sy, b.sx, b.sy);
        for (let k = 0; k < 2; k++) {
          const t = ((now / 1700) + k * 0.5 + (a.id * 0.137 % 1)) % 1;
          const u = 1 - t;
          const x = u * u * a.sx + 2 * u * t * qx + t * t * b.sx;
          const y = u * u * a.sy + 2 * u * t * qy + t * t * b.sy;
          ctx.beginPath(); ctx.arc(x, y, 1.8, 0, Math.PI * 2);
          ctx.fillStyle = hexA(col, 0.95); ctx.fill();
        }
      }
    }
  }

  function drawGraphEdges(now) {
    const g = S.graph;
    if (!g) return;
    const ga = S.gt;
    for (const e of g.links) {
      const a = NODES[e.source.id ?? e.source], b = NODES[e.target.id ?? e.target];
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy);
      ctx.lineWidth = 0.6 + e.wn * 2.6;
      ctx.strokeStyle = `rgba(60, 68, 98, ${(0.07 + e.wn * 0.32) * ga})`;
      ctx.stroke();
    }
    // citation arrows inside the graph: bright for the centre paper (or the hovered one), faint otherwise
    const hub = S.hover != null && NODES[S.hover].inGraph ? S.hover : g.cid;
    for (const e of g.links) {
      if (!e.cite) continue;
      const a = NODES[e.from], b = NODES[e.to];
      const mine = e.from === hub || e.to === hub;
      const [qx, qy] = curve(a.sx, a.sy, b.sx, b.sy, 0.12);
      ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.quadraticCurveTo(qx, qy, b.sx, b.sy);
      ctx.setLineDash([2, 4]); ctx.lineWidth = mine ? 1.3 : 0.8;
      ctx.strokeStyle = `rgba(21, 26, 45, ${(mine ? 0.72 : 0.14) * ga})`; ctx.stroke(); ctx.setLineDash([]);
      if (!REDUCE && mine) {
        const t = ((now / 1900) + (e.from * 0.173 % 1)) % 1, u = 1 - t;
        const x = u * u * a.sx + 2 * u * t * qx + t * t * b.sx, y = u * u * a.sy + 2 * u * t * qy + t * t * b.sy;
        ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2); ctx.fillStyle = `rgba(21, 26, 45, ${ga})`; ctx.fill();
      }
    }
  }

  function drawNodes() {
    const kz = Math.pow(zt.k, 0.45);
    const focusId = S.hover ?? S.selected;
    ctx.save();
    // soft halo pass (multiply, so overlaps deepen like ink on paper)
    ctx.globalCompositeOperation = 'multiply';
    for (const n of NODES) {
      if (n.a < 0.02 || n.rs < 0.02) continue;
      const r = radiusOf(n, kz);
      if (n.sx < -40 || n.sy < -40 || n.sx > W + 40 || n.sy > H + 40) continue;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, r * 2.7, 0, Math.PI * 2);
      ctx.fillStyle = hexA(n.col, 0.07 * n.a); ctx.fill();
      ctx.beginPath(); ctx.arc(n.sx, n.sy, r * 1.65, 0, Math.PI * 2);
      ctx.fillStyle = hexA(n.col, 0.13 * n.a); ctx.fill();
    }
    // contact shadow under every visible stop
    ctx.beginPath();
    for (const n of NODES) {
      if (n.a < 0.6 || n.rs < 0.3) continue;
      if (n.sx < -20 || n.sy < -20 || n.sx > W + 20 || n.sy > H + 20) continue;
      const r = radiusOf(n, kz);
      ctx.moveTo(n.sx + r + 0.8, n.sy + r * 0.32 + 0.6);
      ctx.arc(n.sx, n.sy + r * 0.32 + 0.6, r + 0.8, 0, Math.PI * 2);
    }
    ctx.fillStyle = 'rgba(21, 26, 45, 0.10)'; ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    // cores, smallest first so big papers sit on top
    const order = NODES.filter(n => n.a >= 0.02 && n.rs >= 0.02).sort((a, b) => a.a - b.a || a.r - b.r);
    for (const n of order) {
      const r = radiusOf(n, kz);
      if (n.sx < -20 || n.sy < -20 || n.sx > W + 20 || n.sy > H + 20) continue;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, r, 0, Math.PI * 2);
      ctx.fillStyle = hexA(n.col, n.a); ctx.fill();
      if (n.a > 0.5) {
        ctx.lineWidth = 1; ctx.strokeStyle = `rgba(255,255,255,${0.95 * n.a})`; ctx.stroke();
        if (r > 2.6) {   // a small glint, upper left
          ctx.beginPath(); ctx.arc(n.sx - r * 0.3, n.sy - r * 0.34, r * 0.38, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(255,255,255,${0.34 * n.a})`; ctx.fill();
        }
      }
    }
    // rings
    const ring = (id, col, w, pad) => {
      const n = NODES[id]; if (!n || n.a < 0.05) return;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, radiusOf(n, kz) + pad, 0, Math.PI * 2);
      ctx.lineWidth = w; ctx.strokeStyle = col; ctx.stroke();
    };
    if (S.selected != null) { ring(S.selected, '#151a2d', 2, 3.5); ring(S.selected, hexA(NODES[S.selected].col, 0.9), 1.5, 7); }
    if (S.hover != null && S.hover !== S.selected) ring(S.hover, '#151a2d', 1.5, 3);
    if (S.mode === 'graph' && S.graph) ring(S.graph.cid, hexA(NODES[S.graph.cid].col, 0.5), 2.2, 10.5);
    ctx.restore();
  }

  // expanding rings: a ripple from the hovered paper, a small burst on each paper the wave reaches,
  // a double shock ring on click, and pops as papers appear during timeline play
  function drawFX(now) {
    if (!FX.length) return;
    const kz = Math.pow(zt.k, 0.45);
    ctx.save();
    for (const f of FX) {
      const n = NODES[f.id];
      const t = (now - f.t0) / f.dur;
      if (!n || t < 0 || t > 1 || n.a < 0.05) continue;
      const e = 1 - Math.pow(1 - t, 3);
      const spread = (f.kind === 'shock' ? 130 : f.kind === 'ripple' ? 52 : 18) * SZ;
      ctx.beginPath(); ctx.arc(n.sx, n.sy, radiusOf(n, kz) + 2 + spread * e, 0, Math.PI * 2);
      ctx.strokeStyle = hexA(n.col, (f.kind === 'burst' ? 0.8 : 0.6) * (1 - t) * Math.min(1, n.a));
      ctx.lineWidth = (f.kind === 'shock' ? 2.6 : f.kind === 'ripple' ? 2 : 1.5) * (1 - 0.6 * t);
      ctx.stroke();
    }
    ctx.restore();
  }

  // a faint glass rim so the lens reads as a lens
  function drawLens() {
    if (M.L < 0.01) return;
    const RL = 125 * SZ;
    ctx.save();
    const g = ctx.createRadialGradient(M.cx, M.cy, RL * 0.55, M.cx, M.cy, RL);
    g.addColorStop(0, 'rgba(21, 26, 45, 0)');
    g.addColorStop(0.85, `rgba(21, 26, 45, ${0.03 * M.L})`);
    g.addColorStop(1, 'rgba(21, 26, 45, 0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(M.cx, M.cy, RL, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(M.cx, M.cy, RL * 0.985, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.9 * M.L})`; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.restore();
  }

  function radiusOf(n, kz) {
    const base = lerp(n.r * kz * SZ, n.gr, n.inGraph ? S.gt : 0);
    return Math.max(0.5, base * n.rs * n.ls);
  }

  function drawGhost(now) {
    const gh = S.ghost;
    const links = gh.links.map(i => NODES[i]);
    let x = 0, y = 0;
    links.forEach(n => { x += n.sx; y += n.sy; });
    x /= links.length || 1; y /= links.length || 1;
    gh.sx = x; gh.sy = y;
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    ctx.setLineDash([3, 4]);
    ctx.lineWidth = 1;
    for (const n of links) {
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(n.sx, n.sy);
      ctx.strokeStyle = hexA(n.col, 0.45); ctx.stroke();
    }
    ctx.setLineDash([]);
    const pulse = (now % 1800) / 1800;
    ctx.beginPath(); ctx.arc(x, y, 8 + pulse * 26, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(21, 26, 45, ${0.55 * (1 - pulse)})`; ctx.lineWidth = 2; ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
    star(x, y, 11, 5);
    ctx.lineWidth = 3; ctx.strokeStyle = '#ffffff'; ctx.stroke();
    const sg = ctx.createLinearGradient(x - 11, y - 11, x + 11, y + 11);
    sg.addColorStop(0, '#6d28c9'); sg.addColorStop(0.5, '#e5426f'); sg.addColorStop(1, '#f2892a');
    ctx.fillStyle = sg; ctx.fill();
    ctx.font = '700 14px "Bricolage Grotesque", sans-serif';
    const label = trunc(gh.ext.t, 46);
    halo(label, x, y - 20, '#151a2d', 'center');
    ctx.restore();
  }

  function star(x, y, R1, R2) {
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 ? R2 : R1, a = -Math.PI / 2 + i * Math.PI / 5;
      ctx.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r);
    }
    ctx.closePath();
  }

  function halo(text, x, y, fill, align = 'center', haloW = 4) {
    ctx.textAlign = align; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = haloW; ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.strokeText(text, x, y);
    ctx.fillStyle = fill; ctx.fillText(text, x, y);
  }
  const trunc = (s, n) => s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;

  function wrap2(s, max = 24) {
    if (s.length <= max) return [s];
    const mid = s.length / 2;
    let best = -1, bd = 1e9;
    for (let i = 0; i < s.length; i++) if (s[i] === ' ' && Math.abs(i - mid) < bd) { bd = Math.abs(i - mid); best = i; }
    return best < 0 ? [s] : [s.slice(0, best), s.slice(best + 1)];
  }

  function drawLabels(now) {
    const placed = [];
    const hits = (b) => placed.some(o => b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
    ctx.save();
    const la = S.labelsA;

    if (S.gt > 0.02 && S.graph) {
      // Connected-Papers style: "Author Year" under every node
      const kz = Math.pow(zt.k, 0.45);
      const ids = [S.graph.cid, ...S.graph.ids.filter(i => i !== S.graph.cid).sort((a, b) => P[b].c - P[a].c)];
      for (const id of ids) {
        const n = NODES[id], p = n.p;
        const isC = id === S.graph.cid;
        const txt = `${p.a[0] || 'Anon.'}${p.na > 2 ? ' et al.' : p.na === 2 ? ' & ' + p.a[1] : ''}${p.y ? ', ' + p.y : ''}`;
        ctx.font = isC ? '600 13.5px "IBM Plex Sans", sans-serif' : (id === S.hover ? '600 12px "IBM Plex Sans", sans-serif' : '400 11.5px "IBM Plex Sans", sans-serif');
        const w = ctx.measureText(txt).width;
        const r = radiusOf(n, kz);
        const b = { x: n.sx - w / 2 - 2, y: n.sy + r + 3, w: w + 4, h: 15 };
        if (!isC && id !== S.hover && hits(b)) continue;
        placed.push(b);
        ctx.globalAlpha = S.gt;
        halo(txt, n.sx, n.sy + r + 10, isC ? '#151a2d' : 'rgba(21,26,45,.72)', 'center', 3.5);
      }
      ctx.restore();
      return;
    }

    if (la < 0.02) { ctx.restore(); return; }
    const { gc, rc } = groupCenters();
    const k = zt.k;

    // region labels when zoomed out
    const regionA = clamp((0.92 - k) / 0.2, 0, 1);
    if (regionA > 0.01) {
      const fs = 12.5 * SZ;
      ctx.font = `500 ${fs}px "IBM Plex Mono", monospace`;
      const LS = 'letterSpacing' in ctx;   // real tracking where the canvas supports it (spaces in a mono font are too wide)
      if (LS) ctx.letterSpacing = `${(fs * 0.16).toFixed(1)}px`;
      R.map((r, i) => i).sort((a, b) => (R[b].n || 0) - (R[a].n || 0)).forEach(i => {
        const r = R[i];
        const x = toSX(rc[i][0]);
        let y = toSY(rc[i][1]);
        const txt = r.name.toUpperCase();
        const w = ctx.measureText(txt).width, h = fs * 1.5;
        let b = { x: x - w / 2, y: y - h / 2, w, h };
        if (hits(b)) {
          const dy = [h, -h, 2 * h, -2 * h].find(d => !hits({ ...b, y: b.y + d }));
          if (dy == null) return;
          b = { ...b, y: b.y + dy }; y += dy;
        }
        placed.push(b);
        ctx.globalAlpha = regionA * la;
        halo(txt, x, y, hexA(r.ink, 0.92), 'center', 5);
      });
      if (LS) ctx.letterSpacing = '0px';
    }

    // grove labels
    const groveA = clamp((k - 0.72) / 0.2, 0, 1) * la;
    if (groveA > 0.01) {
      const order = G.map(g => g.id).sort((a, b) => {
        const fa = S.legendHover === a || S.focus?.id === a ? 1 : 0;
        const fb = S.legendHover === b || S.focus?.id === b ? 1 : 0;
        return fb - fa || G[b].n - G[a].n;
      });
      const size = clamp((12.5 + (k - 1) * 1.6) * SZ, 12.5, 20);
      const fdim = S.waveId != null && S.mode === 'map' ? 0.4 : 1;   // step back while a paper's neighbourhood is showing
      for (const g of order) {
        const on = S.legendHover === g || (S.focus?.type === 'grove' && S.focus.id === g);
        const dim = (S.legendHover != null || S.focus) && !on && !(S.focus?.type === 'region' && G[g].region === S.focus.id);
        const lines = wrap2(G[g].name, 22);
        const gl = fdim < 1 ? 0 : (gGlow[g] || 0);   // paper names win over the district swell
        ctx.font = `${on || gl > 0.5 ? 800 : 700} ${on ? size + 2 : size + 2.5 * gl}px "Bricolage Grotesque", sans-serif`;
        const w = Math.max(...lines.map(l => ctx.measureText(l).width));
        const lh = size * 1.12;
        let x = toSX(gc[g][0]), y = toSY(gc[g][1]);
        if (x > 0 && x < W) x = clamp(x, w / 2 + 10, W - w / 2 - 10);   // keep names near the edge readable
        const hgt = lines.length * lh;
        let b = { x: x - w / 2, y: y - hgt / 2, w, h: hgt };
        if (!on && hits(b)) {
          let ok = false;
          for (const dy of [-hgt - 6, hgt + 6, -2 * hgt, 2 * hgt]) {
            const b2 = { ...b, y: b.y + dy };
            if (!hits(b2)) { b = b2; y += dy; ok = true; break; }
          }
          if (!ok) continue;
        }
        placed.push(b);
        ctx.globalAlpha = groveA * (dim ? 0.25 : 1) * Math.max(fdim, gl);
        lines.forEach((l, i) => halo(l, x, y - hgt / 2 + lh * (i + 0.5), on ? '#151a2d' : G[g].label, 'center', 5));
      }
    }

    // names of the papers the focus wave has reached
    if (S.waveId != null && S.mode === 'map' && k < 2.6) {
      const fid = S.waveId, since = now - S.waveAt;
      const ids = [...new Set([...P[fid].cit, ...citedBy[fid]])].sort((a, b) => P[b].c - P[a].c).slice(0, 12);
      const kz = Math.pow(k, 0.45);
      const fs = 11.5 * Math.sqrt(SZ);
      const mine = [];
      const clash = b => mine.some(o => b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
      const F = NODES[fid];
      mine.push({ x: F.sx - 12, y: F.sy - 12, w: 24, h: 24 });
      for (const id of ids) {
        const n = NODES[id], p = n.p;
        const al = clamp((since - waveDelay(n)) / 260, 0, 1);
        if (al <= 0 || n.a < 0.3) continue;
        ctx.font = `500 ${fs}px "IBM Plex Sans", sans-serif`;
        const txt = `${p.a[0] || 'Anon.'}${p.y ? ' ' + p.y : ''}`;
        const w = ctx.measureText(txt).width, r = radiusOf(n, kz);
        const left = n.sx > F.sx;   // write away from the focused paper
        const b = { x: left ? n.sx + r + 4 : n.sx - r - 6 - w, y: n.sy - fs * 0.7, w: w + 2, h: fs * 1.4 };
        if (clash(b)) continue;
        mine.push(b);
        ctx.globalAlpha = al;
        halo(txt, left ? n.sx + r + 5 : n.sx - r - 5, n.sy, 'rgba(21,26,45,.82)', left ? 'left' : 'right', 3.5);
      }
    }

    // paper labels when zoomed well in
    const paperA = clamp((k - 2.6) / 0.8, 0, 1) * la;
    if (paperA > 0.01) {
      ctx.font = '400 11px "IBM Plex Sans", sans-serif';
      const kz = Math.pow(k, 0.45);
      const vis = NODES.filter(n => n.a > 0.5 && n.sx > 0 && n.sx < W && n.sy > 40 && n.sy < H).sort((a, b) => b.p.c - a.p.c).slice(0, 90);
      for (const n of vis) {
        const p = n.p;
        const txt = `${p.a[0] || 'Anon.'}${p.y ? ' ' + p.y : ''}`;
        const w = ctx.measureText(txt).width, r = radiusOf(n, kz);
        const b = { x: n.sx + r + 3, y: n.sy - 7, w: w + 2, h: 14 };
        if (hits(b)) continue;
        placed.push(b);
        ctx.globalAlpha = paperA * Math.min(1, n.a);
        halo(txt, n.sx + r + 4, n.sy, 'rgba(21,26,45,.7)', 'left', 3);
      }
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ interaction
  function pick(mx, my) {
    const kz = Math.pow(zt.k, 0.45);
    let best = null, bd = 1e9;
    for (const n of NODES) {
      if (n.a < 0.2 || n.rs < 0.2) continue;
      if (S.mode === 'graph' && !n.inGraph) continue;
      const r = radiusOf(n, kz) + 5;
      // where it is drawn, or where it really sits (the lens pushes papers aside, then snaps the hovered one back)
      const d = Math.min((n.sx - mx) ** 2 + (n.sy - my) ** 2, (n.bx - mx) ** 2 + (n.by - my) ** 2);
      if (d < r * r && d < bd) { bd = d; best = n.id; }
    }
    return best;
  }

  function onMove(e) {
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    M.x = mx; M.y = my; M.over = true; M.mouse = e.pointerType !== 'touch';
    const id = pick(mx, my);
    setHover(id);
    if (id != null) showTip(id, mx, my);
    // which district is the cursor over? the nearest paper within reach decides
    let g = id != null ? P[id].g : null;
    if (g == null && S.mode === 'map') {
      let bd = (60 * SZ) ** 2;
      for (const n of NODES) {
        if (n.a < 0.3) continue;
        const d = (n.bx - mx) ** 2 + (n.by - my) ** 2;
        if (d < bd) { bd = d; g = n.p.g; }
      }
    }
    S.areaGrove = g;
    kick();
  }

  function setHover(id) {
    if (id === S.hover) return;
    S.hover = id;
    canvas.classList.toggle('pointer', id != null);
    if (id == null) hideTip();
    kick();
  }

  function showTip(id, mx, my) {
    const p = P[id], g = G[p.g];
    const inL = p.cit.length, outL = citedBy[id].length;
    tip.innerHTML = `
      <div class="tt-grove" style="color:${g.ink}">${esc(g.name)}</div>
      <div class="tt-title">${esc(p.t)}</div>
      <div class="tt-meta">${esc(authorLine(p, 3))}${p.y ? ' · ' + p.y : ''}${p.v ? '<br><i>' + esc(trunc(p.v, 60)) + '</i>' : ''}</div>
      <div class="tt-meta">${p.c ? fmt(p.c) + ' citations worldwide · ' : ''}${inL + outL} links in your library</div>
      <div class="tt-hint">${S.mode === 'graph' ? (id === S.graph?.cid ? 'Centre of this graph' : 'Click to re-centre the graph here') : 'Click to open · double-click for its connections'}</div>`;
    const sr = stage.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
    const ox = cr.left - sr.left, oy = cr.top - sr.top;
    const tw = tip.offsetWidth || 300, th = tip.offsetHeight || 120;
    let x = ox + mx + 16, y = oy + my + 14;
    if (x + tw > sr.width - 8) x = ox + mx - tw - 16;
    if (y + th > oy + H - 8) y = oy + my - th - 14;
    tip.style.left = x + 'px'; tip.style.top = Math.max(8, y) + 'px';
    tip.classList.add('show');
  }
  function hideTip() { tip.classList.remove('show'); }

  function onClick(e) {
    const rect = canvas.getBoundingClientRect();
    const id = pick(e.clientX - rect.left, e.clientY - rect.top);
    if (S.mode === 'graph') {
      if (id != null && id !== S.graph.cid) enterGraph(id);
      else if (id != null) select(id);
      return;
    }
    if (id != null) select(id);
    else if (S.ghost) clearGhost();
    else if (S.selected != null) select(null);
  }

  function onDblClick(e) {
    const rect = canvas.getBoundingClientRect();
    const id = pick(e.clientX - rect.left, e.clientY - rect.top);
    if (id != null && S.mode !== 'graph') enterGraph(id);
  }

  function onKey(e) {
    const inInput = e.target.matches('input, select, textarea');
    if (e.key === '/' && !inInput) { e.preventDefault(); $('#search').focus(); return; }
    if (e.key === 'Escape') {
      if (inInput) { e.target.blur(); }
      if ($('#search').value) { $('#search').value = ''; runSearch(''); return; }
      if (S.ghost) { clearGhost(); return; }
      if (S.mode === 'graph') { exitGraph(); return; }
      if (S.selected != null) { select(null); return; }
      if (S.focus) { setFocus(null); return; }
    }
  }

  function select(id, opts = {}) {
    if (id != null && id !== S.selected && !REDUCE) {
      const t = performance.now();
      FX.push({ kind: 'shock', id, t0: t, dur: 1000 }, { kind: 'shock', id, t0: t + 160, dur: 1000 });
    }
    S.selected = id;
    if (id == null) renderOverview(); else renderPaper(id);
    if (id != null && opts.fly) flyTo(id);
    kick();
  }

  function flyTo(id, k = null) {
    const n = NODES[id];
    const kk = k ?? Math.max(zt.k, 2.2);
    const t = d3.zoomIdentity.translate(W / 2 - kk * (CX + n.x * SCALE), (TOP + H) / 2 - kk * (CY + n.y * SCALE)).scale(kk);
    d3.select(canvas).transition().duration(REDUCE ? 0 : 1000).ease(d3.easeCubicInOut).call(zoom.transform, t);
  }

  function fitTo(ids, pad = 70) {
    const xs = ids.map(i => NODES[i].x), ys = ids.map(i => NODES[i].y);
    const x0 = CX + d3.min(xs) * SCALE, x1 = CX + d3.max(xs) * SCALE;
    const y0 = CY + d3.min(ys) * SCALE, y1 = CY + d3.max(ys) * SCALE;
    const top = TOP;
    const k = clamp(Math.min((W - pad * 2) / (x1 - x0 || 1), (H - top - pad * 2) / (y1 - y0 || 1)), 0.6, 4.5);
    const t = d3.zoomIdentity.translate(W / 2 - k * (x0 + x1) / 2, top + (H - top) / 2 - k * (y0 + y1) / 2).scale(k);
    d3.select(canvas).transition().duration(REDUCE ? 0 : 1000).ease(d3.easeCubicInOut).call(zoom.transform, t);
  }

  function resetZoom() {
    d3.select(canvas).transition().duration(REDUCE ? 0 : 800).ease(d3.easeCubicInOut).call(zoom.transform, d3.zoomIdentity);
  }

  function setFocus(f) {
    const same = f && S.focus && f.type === S.focus.type && f.id === S.focus.id;
    S.focus = same ? null : f;
    if (S.focus) {
      const ids = P.filter(p => S.focus.type === 'grove' ? p.g === S.focus.id : p.r === S.focus.id).map(p => p.id);
      fitTo(ids);
    } else resetZoom();
    if (S.selected == null) renderOverview();
    kick();
  }

  // ------------------------------------------------------------------ graph mode
  function simOf(i, j) {
    for (const [k, s] of P[i].nb) if (k === j) return s;
    for (const [k, s] of P[j].nb) if (k === i) return s;
    return null;
  }

  function buildGraph(cid) {
    const p = P[cid];
    const set = new Set([cid]);
    p.nb.slice(0, 20).forEach(([j]) => set.add(j));
    const direct = [...new Set([...p.cit, ...citedBy[cid]])].filter(j => !set.has(j));
    direct.sort((a, b) => (simOf(cid, b) ?? 0) - (simOf(cid, a) ?? 0) || P[b].c - P[a].c);
    direct.slice(0, 12).forEach(j => set.add(j));
    const ids = [...set];
    const edges = new Map();
    const key = (a, b) => a < b ? `${a}-${b}` : `${b}-${a}`;
    for (const i of ids) {
      let added = 0;
      for (const [j, s] of P[i].nb) {
        if (!set.has(j)) continue;
        const k = key(i, j);
        if (!edges.has(k)) edges.set(k, { source: i, target: j, s, cite: 0 });
        if (++added >= (i === cid ? 40 : 4)) break;
      }
      for (const j of P[i].cit) {
        if (!set.has(j)) continue;
        const k = key(i, j);
        const e = edges.get(k) || { source: i, target: j, s: simOf(i, j), cite: 0 };
        e.cite = 1; e.from = i; e.to = j;
        edges.set(k, e);
      }
    }
    const links = [...edges.values()];
    const known = links.map(l => l.s).filter(s => s != null);
    const smin = d3.min(known) ?? 0.3, smax = d3.max(known) ?? 1;
    links.forEach(l => { if (l.s == null) l.s = smin; l.wn = clamp((l.s - smin) / (smax - smin || 1), 0, 1); });
    return { cid, ids, links };
  }

  function enterGraph(cid, push = true) {
    if (S.play) stopPlay();
    clearGhost(true);
    const wasGraph = S.mode === 'graph';
    if (wasGraph && push && S.graph) S.history.push(S.graph.cid);
    if (!wasGraph) { S.savedZoom = zt; S.history = []; }
    const prev = wasGraph && S.graph ? new Map(S.graph.nodes.map(n => [n.id, n])) : null;
    const g = buildGraph(cid);
    const centerPrev = prev?.get(cid);
    const nodes = g.ids.map(id => {
      const old = prev?.get(id);
      let x, y;
      if (old) { x = old.x; y = old.y; }
      else if (centerPrev) { x = centerPrev.x + (Math.random() - 0.5) * 80; y = centerPrev.y + (Math.random() - 0.5) * 80; }
      else { x = NODES[id].x * SCALE; y = NODES[id].y * SCALE; }
      return { id, x, y, r: NODES[id].gr };
    });
    if (S.sim) S.sim.stop();
    NODES.forEach(n => { n.inGraph = false; });
    g.ids.forEach(id => { NODES[id].inGraph = true; NODES[id].gx = NODES[id].x; NODES[id].gy = NODES[id].y; });
    nodes.forEach(n => { NODES[n.id].gx = n.x / SCALE; NODES[n.id].gy = n.y / SCALE; });
    g.nodes = nodes;
    const landscape = W / Math.max(1, H - 60);
    S.sim = d3.forceSimulation(nodes)
      .force('link', d3.forceLink(g.links).id(d => d.id).distance(l => 90 + (1 - l.wn) * 170).strength(l => 0.12 + 0.55 * l.wn))
      .force('charge', d3.forceManyBody().strength(-340).distanceMax(600))
      .force('collide', d3.forceCollide(d => d.r + 13).strength(0.85))
      .force('x', d3.forceX(0).strength(d => d.id === cid ? 0.6 : 0.03 / landscape))
      .force('y', d3.forceY(0).strength(d => d.id === cid ? 0.6 : 0.05 * landscape))
      .alpha(1).alphaDecay(REDUCE ? 0.2 : 0.026).velocityDecay(0.36)
      .on('tick', () => {
        nodes.forEach(n => { NODES[n.id].gx = n.x / SCALE; NODES[n.id].gy = n.y / SCALE; });
        if (!g.fitted && S.sim.alpha() < 0.3) { g.fitted = true; fitGraph(); }   // frame it once it has mostly unfolded
        kick();
      })
      .on('end', () => fitGraph());
    S.graph = g;
    S.mode = 'graph'; S.gtTarget = 1;
    const gy = d3.extent(g.ids, id => P[id].y);
    S.graphYear = gy[0] && gy[1] > gy[0] ? yearColor.copy().domain(gy) : null;
    if (S.color === 'year') setColorMode('year');
    stage.classList.add('graph');
    if (!wasGraph) d3.select(canvas).transition().duration(REDUCE ? 0 : 900).ease(d3.easeCubicInOut).call(zoom.transform, d3.zoomIdentity);
    S.selected = cid;
    $('#graph-bar').classList.add('show');
    $('#gb-prev').style.display = S.history.length ? '' : 'none';
    $('#gb-title').innerHTML = `Connected papers for <b>${esc(trunc(P[cid].t, 80))}</b>`;
    renderPaper(cid);
    hideTip();
    kick();
  }

  function fitGraph() {
    if (S.mode !== 'graph' || !S.graph) return;
    const ns = S.graph.nodes;
    const x0 = d3.min(ns, n => n.x - n.r) - 50, x1 = d3.max(ns, n => n.x + n.r) + 50;
    const y0 = d3.min(ns, n => n.y - n.r) - 30, y1 = d3.max(ns, n => n.y + n.r) + 56;
    const top = Math.max(TOP, 100);
    const k = clamp(Math.min(W / (x1 - x0), (H - top) / (y1 - y0)), 0.5, 1.6);
    const cx = CX + (x0 + x1) / 2, cy = CY + (y0 + y1) / 2;
    const t = d3.zoomIdentity.translate(W / 2 - k * cx, top + (H - top) / 2 - k * cy).scale(k);
    d3.select(canvas).transition().duration(REDUCE ? 0 : 700).call(zoom.transform, t);
  }

  function exitGraph() {
    if (S.mode !== 'graph') return;
    S.gtTarget = 0;
    S.graphYear = null;
    if (S.color === 'year') setColorMode('year');
    if (S.sim) S.sim.stop();
    $('#graph-bar').classList.remove('show');
    stage.classList.remove('graph');
    d3.select(canvas).transition().duration(REDUCE ? 0 : 900).ease(d3.easeCubicInOut).call(zoom.transform, S.savedZoom || d3.zoomIdentity);
    kick();
  }
  function finishExitGraph() {
    S.mode = 'map';
    NODES.forEach(n => { n.inGraph = false; });
    S.graph = null; S.sim = null;
    if (S.selected != null) renderPaper(S.selected);
  }

  // ------------------------------------------------------------------ ghost (outside papers placed on the map)
  function placeGhost(ext) {
    if (S.mode === 'graph') exitGraph();
    if (S.play) stopPlay();
    S.ghost = { ext, links: ext.links };
    S.selected = null;
    renderExternal(ext);
    fitTo(ext.links, 90);
    document.getElementById('map').scrollIntoView({ behavior: REDUCE ? 'auto' : 'smooth' });
    kick();
  }
  function clearGhost(silent) {
    if (!S.ghost) return;
    S.ghost = null;
    if (!silent) { renderOverview(); resetZoom(); }
    kick();
  }

  // ------------------------------------------------------------------ toolbar
  function buildToolbar() {
    $$('[data-layout]').forEach(b => b.addEventListener('click', () => {
      $$('[data-layout]').forEach(x => x.classList.toggle('on', x === b));
      morphTo(b.dataset.layout);
    }));
    $$('[data-color]').forEach(b => b.addEventListener('click', () => {
      $$('[data-color]').forEach(x => x.classList.toggle('on', x === b));
      setColorMode(b.dataset.color);
      updateTimelineColors();
    }));
    $$('[data-links]').forEach(b => b.addEventListener('click', () => {
      $$('[data-links]').forEach(x => x.classList.toggle('on', x === b));
      S.links = b.dataset.links; kick();
    }));
    const sel = $('#col-select');
    if (!D.collections.length) $('#col-seg').style.display = 'none';
    D.collections.forEach((c, i) => {
      const n = P.filter(p => p.col.includes(i)).length;
      const o = document.createElement('option'); o.value = i; o.textContent = `${c.split(' / ').pop()} (${n})`;
      sel.appendChild(o);
    });
    sel.addEventListener('change', () => {
      S.collection = sel.value;
      if (S.selected == null && !S.ghost) renderOverview();
      kick();
    });

    const input = $('#search');
    let kb = -1;
    input.addEventListener('input', () => { kb = -1; runSearch(input.value); });
    input.addEventListener('keydown', e => {
      const btns = $$('#search-results button');
      if (e.key === 'ArrowDown') { kb = Math.min(btns.length - 1, kb + 1); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { kb = Math.max(0, kb - 1); e.preventDefault(); }
      else if (e.key === 'Enter') { (btns[Math.max(0, kb)] || {}).click?.(); return; }
      else return;
      btns.forEach((b, i) => b.classList.toggle('kb', i === kb));
      btns[kb]?.scrollIntoView({ block: 'nearest' });
    });
    input.addEventListener('blur', () => setTimeout(() => $('#search-results').classList.remove('open'), 180));
    input.addEventListener('focus', () => { if (input.value) $('#search-results').classList.add('open'); });

    $('#zoom-in').addEventListener('click', () => d3.select(canvas).transition().duration(350).call(zoom.scaleBy, 1.6));
    $('#zoom-out').addEventListener('click', () => d3.select(canvas).transition().duration(350).call(zoom.scaleBy, 1 / 1.6));
    $('#zoom-reset').addEventListener('click', () => { if (S.mode === 'graph') fitGraph(); else { S.focus = null; resetZoom(); renderOverviewIfIdle(); kick(); } });
    $('#gb-back').addEventListener('click', exitGraph);
    $('#gb-prev').addEventListener('click', () => { const id = S.history.pop(); if (id != null) enterGraph(id, false); });
  }

  function renderOverviewIfIdle() { if (S.selected == null && !S.ghost) renderOverview(); }

  function runSearch(q) {
    const box = $('#search-results');
    const terms = q.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (!terms.length) { S.hits = null; box.classList.remove('open'); box.innerHTML = ''; renderOverviewIfIdle(); kick(); return; }
    const hits = P.filter((p, i) => terms.every(t => hay[i].includes(t)));
    S.hits = new Set(hits.map(p => p.id));
    hits.sort((a, b) => {
      const ta = terms.every(t => a.t.toLowerCase().includes(t)) ? 1 : 0;
      const tb = terms.every(t => b.t.toLowerCase().includes(t)) ? 1 : 0;
      return tb - ta || b.c - a.c;
    });
    box.innerHTML = hits.length
      ? hits.slice(0, 40).map(p => `<button data-id="${p.id}"><span class="sr-t"><span class="dot" style="background:${G[p.g].color}"></span>${esc(p.t)}</span><span class="sr-m">${esc(authorLine(p, 2))}${p.y ? ' · ' + p.y : ''} · ${esc(G[p.g].name)}</span></button>`).join('')
      : `<div style="padding:10px 12px;color:var(--muted);font-size:13px">No papers match “${esc(q)}”.</div>`;
    box.classList.add('open');
    $$('button', box).forEach(b => b.addEventListener('mousedown', e => {
      e.preventDefault();
      const id = +b.dataset.id;
      box.classList.remove('open');
      if (S.mode === 'graph') enterGraph(id); else select(id, { fly: true });
    }));
    renderOverviewIfIdle();
    kick();
  }

  // ------------------------------------------------------------------ timeline
  let tl = {};
  function buildTimeline() {
    const svg = d3.select('#timeline-svg');
    const el = $('#timeline');
    const counts = d3.rollup(P.filter(p => p.y), v => d3.rollup(v, w => w.length, p => p.g), p => Math.max(p.y, T0));
    const years = d3.range(T0, Y1 + 1);
    const stackData = years.map(y => { const row = { y }; G.forEach(g => row[g.id] = counts.get(y)?.get(g.id) || 0); return row; });
    const series = d3.stack().keys(G.map(g => g.id))(stackData);
    tl = { svg, el, years, series, stackData };

    const draw = () => {
      const w = el.clientWidth, h = el.clientHeight;
      const m = { l: 64, r: 18, t: 24, b: 20 };
      svg.attr('viewBox', `0 0 ${w} ${h}`);
      const x = d3.scaleBand().domain(years).range([m.l, w - m.r]).paddingInner(0.18);
      const ymax = d3.max(stackData, d => d3.sum(G, g => d[g.id]));
      const y = d3.scaleLinear().domain([0, ymax]).range([h - m.b, m.t]);
      tl.x = x; tl.m = m; tl.w = w; tl.h = h;
      svg.selectAll('*').remove();
      tl.bars = svg.append('g').selectAll('g').data(series).join('g')
        .attr('data-g', d => d.key)
        .selectAll('rect').data(d => d.map(v => ({ v, g: d.key }))).join('rect')
        .attr('x', d => x(d.v.data.y)).attr('width', x.bandwidth())
        .attr('y', d => y(d.v[1])).attr('height', d => Math.max(0, y(d.v[0]) - y(d.v[1])));
      updateTimelineColors();
      const ticks = [T0, ...years.filter(yy => yy % (w < 600 ? 10 : 5) === 0 && yy - T0 > 2)];
      svg.append('g').attr('class', 'axis').attr('transform', `translate(0,${h - m.b})`)
        .call(d3.axisBottom(x).tickValues(ticks).tickSize(3).tickPadding(4).tickFormat(yy => yy === T0 && T0 > Y0 ? `≤${T0}` : yy))
        .call(g => g.select('.domain').remove());
      tl.cursor = svg.append('line').attr('y1', m.t - 6).attr('y2', h - m.b).attr('stroke', '#151a2d').attr('stroke-width', 2).attr('opacity', 0);
      const brush = d3.brushX().extent([[m.l, m.t - 6], [w - m.r, h - m.b]])
        .on('brush end', ({ selection, sourceEvent }) => {
          if (!sourceEvent) return;
          if (!selection) { S.years = null; }
          else {
            const inYears = years.filter(yy => { const c = x(yy) + x.bandwidth() / 2; return c >= selection[0] && c <= selection[1]; });
            S.years = inYears.length ? [inYears[0], inYears[inYears.length - 1]] : null;
          }
          updateTimelineColors();
          renderOverviewIfIdle();
          kick();
        });
      tl.brush = brush;
      tl.brushG = svg.append('g').call(brush);
      if (S.years) tl.brushG.call(brush.move, [x(S.years[0]), x(S.years[1]) + x.bandwidth()]);
    };
    draw();
    new ResizeObserver(draw).observe(el);
    $('#play').addEventListener('click', () => S.play ? stopPlay() : startPlay());
  }

  function updateTimelineColors() {
    if (!tl.bars) return;
    tl.bars
      .attr('fill', d => {
        if (S.color === 'year') return yearColor(d.v.data.y);
        if (S.color === 'cites') return '#b9bfd0';
        return G[d.g].color;
      })
      .attr('opacity', d => {
        const yy = d.v.data.y;
        if (S.play) return yy <= S.play.year ? 0.95 : 0.12;
        if (S.years && (yy < S.years[0] || yy > S.years[1])) return 0.18;
        return 0.85;
      });
  }

  function startPlay() {
    if (S.mode === 'graph') exitGraph();
    clearGhost(true);
    S.years = null; if (tl.brushG) tl.brushG.call(tl.brush.move, null);
    const start = T0;
    S.play = { t0: performance.now(), start, year: start - 1 };
    $('#play-icon').innerHTML = '<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>';
    $('#big-year').classList.add('show');
    kick();
  }
  function stopPlay() {
    S.play = null;
    $('#play-icon').innerHTML = '<path d="M7 4v16l13-8z"/>';
    $('#big-year').classList.remove('show');
    if (tl.cursor) tl.cursor.attr('opacity', 0);
    updateTimelineColors();
    kick();
  }
  function advancePlay(now) {
    const msPerYear = 290;
    const yr = S.play.start - 1 + (now - S.play.t0) / msPerYear;
    const shown = Math.floor(yr);
    if (shown !== S.play.year) {
      S.play.year = shown;
      if (!REDUCE) for (const n of NODES) if (n.p.y && Math.max(n.p.y, T0) === shown) FX.push({ kind: 'burst', id: n.id, t0: now + Math.random() * 200, dur: 650 });
      $('#big-year').textContent = Math.min(shown, Y1);
      updateTimelineColors();
    }
    if (tl.x && tl.cursor) {
      const yy = clamp(yr, T0, Y1 + 1);
      const fl = Math.floor(yy);
      const xx = (tl.x(Math.min(fl, Y1)) ?? tl.m.l) + tl.x.step() * (yy - fl);
      tl.cursor.attr('x1', xx).attr('x2', xx).attr('opacity', 1);
    }
    if (yr > Y1 + 2.5) stopPlay();
  }

  // ------------------------------------------------------------------ panel
  function authorLine(p, k = 3) {
    if (!p.a.length) return 'Unknown author';
    if (p.na <= k) return p.a.slice(0, k).join(', ').replace(/, ([^,]*)$/, p.na > 1 ? ' & $1' : ', $1');
    return `${p.a.slice(0, k).join(', ')} et al.`;
  }

  function renderStats() {
    const yrs = P.map(p => p.y).filter(Boolean);
    const stats = [
      [fmt(N), 'papers in the library, each one a dot on the map'],
      [fmt(D.meta.citations), 'citations between papers you saved', true],
      [`${G.length}`, `districts of related work, nested in ${R.length} regions`],
      [`${d3.min(yrs)}–${d3.max(yrs)}`, `publication years, median ${d3.median(yrs)}`],
      [`${D.foundations.length}`, 'papers your library keeps citing that you haven’t saved', true],
    ];
    $('#stats').innerHTML = stats.map(([n, l, acc]) => `<div class="stat"><div class="num${acc ? ' accent' : ''}">${n}</div><div class="lbl">${l}</div></div>`).join('');
    countUp($$('#stats .num'));
  }

  function renderOverview() {
    if (S.ghost) return;
    const act = activeSet();
    const shown = act ? P.filter(act).length : N;
    const filtersOn = act != null;
    const filterBits = [];
    if (S.years) filterBits.push(`${S.years[0]}–${S.years[1]}`);
    if (S.collection !== '') filterBits.push(`“${D.collections[+S.collection].split(' / ').pop()}”`);
    if (S.hits) filterBits.push(`matching “${esc($('#search').value)}”`);
    if (S.focus) filterBits.push(S.focus.type === 'grove' ? G[S.focus.id].name : R[S.focus.id].name);
    const counts = act ? d3.rollup(P.filter(act), v => v.length, p => p.g) : null;

    panel.innerHTML = `
      <h3>${filtersOn ? 'Showing' : 'Whole library'}</h3>
      <div class="bigline"><span class="n">${fmt(shown)}</span><span class="l">${filtersOn ? 'of ' + fmt(N) + ' papers' : 'papers mapped'}</span></div>
      ${filtersOn ? `<div style="font-size:13px;color:var(--muted);margin-bottom:4px">${filterBits.join(' · ')} <button class="linkish" id="clear-filters">clear</button></div>` : `
      <div class="bigline"><span class="n accent">${fmt(D.meta.citations)}</span><span class="l">citations between them</span></div>`}
      <hr>
      <h3>Regions &amp; districts</h3>
      <div id="legend">${R.map(r => `
        <div class="legend-region">
          <div class="lr-name" data-region="${r.id}" style="color:${r.ink}"><span>${esc(r.name)}</span><span>${r.n}</span></div>
          ${r.groves.map(g => {
            const c = counts ? counts.get(g) || 0 : G[g].n;
            const on = S.focus?.type === 'grove' && S.focus.id === g;
            return `<button class="legend-row${on ? ' on' : ''}${counts && !c ? ' dim' : ''}" data-grove="${g}" style="color:${G[g].color}">
              <span class="sw" style="background:${G[g].color}"></span><span class="nm" style="color:var(--ink)">${esc(G[g].name)}</span><span class="ct">${c}</span></button>`;
          }).join('')}
        </div>`).join('')}
      </div>
      <hr>
      <p class="empty-note" style="font-style:normal">Click a district to fly there. Click any dot to open the paper; double-click to see its <b>connected papers</b> graph.</p>`;
    $$('[data-grove]', panel).forEach(b => {
      const g = +b.dataset.grove;
      b.addEventListener('mouseenter', () => { S.legendHover = g; kick(); });
      b.addEventListener('mouseleave', () => { S.legendHover = null; kick(); });
      b.addEventListener('click', () => { if (S.mode === 'graph') exitGraph(); setFocus({ type: 'grove', id: g }); });
    });
    $$('[data-region]', panel).forEach(b => b.addEventListener('click', () => { if (S.mode === 'graph') exitGraph(); setFocus({ type: 'region', id: +b.dataset.region }); }));
    $('#clear-filters')?.addEventListener('click', clearFilters);
  }

  function clearFilters() {
    S.years = null; if (tl.brushG) tl.brushG.call(tl.brush.move, null);
    S.collection = ''; $('#col-select').value = '';
    $('#search').value = ''; S.hits = null;
    S.focus = null; resetZoom();
    updateTimelineColors(); renderOverview(); kick();
  }

  const absCache = new Map();
  async function fetchAbstract(oa) {
    if (!oa) return '';
    if (absCache.has(oa)) return absCache.get(oa);
    try {
      const r = await fetch(`https://api.openalex.org/works/${oa}?select=abstract_inverted_index`);
      const j = await r.json();
      const inv = j.abstract_inverted_index;
      let txt = '';
      if (inv) {
        const pos = [];
        for (const [w, idx] of Object.entries(inv)) for (const i of idx) pos[i] = w;
        txt = pos.filter(Boolean).join(' ');
      }
      absCache.set(oa, txt);
      return txt;
    } catch { return ''; }
  }

  function relRows(ids, withSim) {
    return ids.map(([id, s]) => {
      const p = P[id];
      return `<button class="rel-row" data-id="${id}"><span class="sw" style="background:${G[p.g].color}"></span>
        <span>${esc(trunc(p.t, 92))}${withSim ? `<span class="simbar" style="width:${Math.round(clamp((s - 0.35) / 0.55, 0.06, 1) * 100)}%"></span>` : ''}</span>
        <span class="yr">${p.y || ''}</span></button>`;
    }).join('');
  }

  function renderPaper(id) {
    const p = P[id], g = G[p.g], r = R[p.r];
    const cites = p.cit.map(j => [j]).sort((a, b) => (P[b[0]].y || 0) - (P[a[0]].y || 0));
    const citers = citedBy[id].map(j => [j]).sort((a, b) => (P[b[0]].y || 0) - (P[a[0]].y || 0));
    const link = p.doi ? `https://doi.org/${p.doi}` : p.url;
    const inGraph = S.mode === 'graph';
    const isCenter = inGraph && S.graph?.cid === id;
    panel.innerHTML = `
      <div class="paper-card">
        <div class="crumbs"><span class="sw" style="background:${g.color}"></span><span style="color:${r.ink}">${esc(r.name)}</span><span class="sep">/</span><span style="color:${g.ink}">${esc(g.name)}</span></div>
        <h2>${esc(p.t)}</h2>
        <div class="authors">${esc(p.a.slice(0, 8).join(', '))}${p.na > 8 ? ` and ${p.na - 8} more` : ''}</div>
        <div class="venue">${esc(p.v)}${p.v && p.y ? ' · ' : ''}${p.y || ''}</div>
        <div class="nums">
          <div><b>${p.c ? fmt(p.c) : '–'}</b><span>citations worldwide</span></div>
          <div><b>${p.cit.length}</b><span>it cites here</span></div>
          <div><b>${citedBy[id].length}</b><span>cite it here</span></div>
        </div>
        <div class="btns">
          ${isCenter ? '' : `<button class="btn primary" id="go-graph">${inGraph ? 'Re-centre graph here' : 'Explore connections'} →</button>`}
          ${link ? `<a class="btn" href="${esc(link)}" target="_blank" rel="noopener">Open paper ↗</a>` : ''}
          <a class="btn" href="zotero://select/library/items/${esc(p.zkey)}" title="Opens the item in Zotero desktop">Zotero</a>
        </div>
        <div class="abstract clamp" id="abs">${p.oa ? '<span class="empty-note">Fetching abstract from OpenAlex…</span>' : ''}</div>
        <div id="abs-more"></div>
        ${p.kw.length ? `<div class="chips">${p.kw.map(k => `<span class="chip">${esc(k)}</span>`).join('')}</div>` : ''}
        <div class="rel">
          <h4><span>Most similar</span><span>by meaning + citations</span></h4>
          ${relRows(p.nb.slice(0, 8), true)}
          <h4><span>It cites, in your library</span><span>${cites.length}</span></h4>
          ${cites.length ? relRows(cites.slice(0, 30)) : '<div class="empty-note">No citations to other papers you saved.</div>'}
          <h4><span>Cited by, in your library</span><span>${citers.length}</span></h4>
          ${citers.length ? relRows(citers.slice(0, 30)) : '<div class="empty-note">Nothing you saved cites this one.</div>'}
        </div>
        <hr>
        <button class="linkish" id="back-overview">← Back to the whole library</button>
      </div>`;
    $('#go-graph')?.addEventListener('click', () => enterGraph(id));
    $('#back-overview').addEventListener('click', () => { if (S.mode === 'graph') exitGraph(); select(null); });
    $$('.rel-row', panel).forEach(b => {
      const j = +b.dataset.id;
      b.addEventListener('click', () => { if (S.mode === 'graph') enterGraph(j); else select(j, { fly: true }); });
      b.addEventListener('mouseenter', () => { if (S.mode === 'graph' && !NODES[j].inGraph) return; S.hover = j; kick(); });
      b.addEventListener('mouseleave', () => { S.hover = null; kick(); });
    });
    panel.scrollTop = 0;
    fetchAbstract(p.oa).then(txt => {
      if (S.selected !== id) return;
      const el = $('#abs');
      if (!el) return;
      if (!txt) { el.innerHTML = '<span class="empty-note">No abstract available from OpenAlex.</span>'; return; }
      el.textContent = txt;
      if (el.scrollHeight > el.clientHeight + 4) {
        $('#abs-more').innerHTML = '<button class="linkish">Read the full abstract</button>';
        $('#abs-more button').addEventListener('click', () => { el.classList.remove('clamp'); $('#abs-more').innerHTML = ''; });
      }
    });
  }

  function renderExternal(e) {
    const link = e.doi ? `https://doi.org/${e.doi}` : `https://openalex.org/${e.oa}`;
    const linked = e.links.map(j => [j]).sort((a, b) => (P[b[0]].y || 0) - (P[a[0]].y || 0));
    const gc = d3.rollups(e.links, v => v.length, j => P[j].g).sort((a, b) => b[1] - a[1]);
    panel.innerHTML = `
      <div class="paper-card">
        <div class="crumbs"><span style="color:var(--accent)">★ Not in your library</span></div>
        <h2>${esc(e.t)}</h2>
        <div class="authors">${esc(e.a.join(', '))}${e.a.length >= 4 ? ' et al.' : ''}</div>
        <div class="venue">${esc(e.v)}${e.v && e.y ? ' · ' : ''}${e.y || ''}</div>
        <div class="nums">
          <div><b>${fmt(e.c)}</b><span>citations worldwide</span></div>
          <div><b>${e.n}</b><span>links to your papers</span></div>
        </div>
        <div class="btns"><a class="btn primary" href="${esc(link)}" target="_blank" rel="noopener">Open paper ↗</a><button class="btn" id="ghost-clear">Clear</button></div>
        <div class="abstract clamp" id="abs"><span class="empty-note">Fetching abstract from OpenAlex…</span></div>
        <div class="bbar" style="display:flex;height:7px;border-radius:4px;overflow:hidden;gap:1px;margin:12px 0 4px">${gc.map(([g, c]) => `<i style="flex:${c};background:${G[g].color}"></i>`).join('')}</div>
        <div style="font-size:12.5px;color:var(--muted)">Mostly ${gc.slice(0, 2).map(([g]) => esc(G[g].name)).join(' and ')}</div>
        <div class="rel"><h4><span>Your papers it connects to</span><span>${e.n}</span></h4>${relRows(linked)}</div>
      </div>`;
    $('#ghost-clear').addEventListener('click', () => clearGhost());
    $$('.rel-row', panel).forEach(b => {
      const j = +b.dataset.id;
      b.addEventListener('click', () => { clearGhost(true); select(j, { fly: true }); });
      b.addEventListener('mouseenter', () => { S.hover = j; kick(); });
      b.addEventListener('mouseleave', () => { S.hover = null; kick(); });
    });
    fetchAbstract(e.oa).then(txt => {
      const el = $('#abs'); if (!el || S.ghost?.ext !== e) return;
      el.textContent = txt || 'No abstract available from OpenAlex.';
    });
  }

  // ------------------------------------------------------------------ sections
  function buildGroveCards() {
    const host = $('#grove-cards');
    host.className = 'region-pack';
    // pack regions into rows of four grove-columns so no row has a hole
    const left = [...R].sort((a, b) => b.groves.length - a.groves.length || a.id - b.id);
    const rows = [];
    while (left.length) {
      const row = [left.shift()];
      let cap = 4 - Math.min(4, row[0].groves.length);
      for (let i = 0; i < left.length && cap > 0;) {
        if (left[i].groves.length <= cap) { cap -= left[i].groves.length; row.push(left.splice(i, 1)[0]); } else i++;
      }
      rows.push(row.sort((a, b) => a.id - b.id));
    }
    rows.sort((a, b) => a[0].id - b[0].id);
    host.innerHTML = rows.flat().map(r => `
      <div class="region-block" style="--n:${Math.min(4, r.groves.length)}">
        <div class="region-head">
          <h3 style="color:${r.ink}">${esc(r.name)}</h3><span class="rc">${r.n} papers${r.groves.length > 1 ? ` · ${r.groves.length} districts` : ''}</span>
          <span class="rbar">${r.groves.map(g => `<i style="background:${G[g].color}"></i>`).join('')}</span>
        </div>
        ${r.groves.map(g => groveCard(G[g])).join('')}
      </div>`).join('');
    $$('[data-fly-grove]', host).forEach(el => el.addEventListener('click', () => {
      document.getElementById('map').scrollIntoView({ behavior: REDUCE ? 'auto' : 'smooth' });
      if (S.mode === 'graph') exitGraph();
      select(null);
      S.focus = null;
      setFocus({ type: 'grove', id: +el.dataset.flyGrove });
    }));
    $$('[data-open]', host).forEach(el => el.addEventListener('click', () => {
      document.getElementById('map').scrollIntoView({ behavior: REDUCE ? 'auto' : 'smooth' });
      if (S.mode === 'graph') exitGraph();
      select(+el.dataset.open, { fly: true });
    }));
    // sparklines
    $$('.spark', host).forEach(svgEl => {
      const g = +svgEl.dataset.g;
      const ys = P.filter(p => p.g === g && p.y).map(p => p.y);
      const lo = Math.max(T0, 1990), bins = d3.range(lo, Y1 + 1);
      const cnt = bins.map(b => ys.filter(y => (b === lo ? y <= b : y === b)).length);
      const w = 240, h = 30, bw = w / bins.length;
      const ymax = d3.max(cnt) || 1;
      svgEl.setAttribute('viewBox', `0 0 ${w} ${h + 12}`);
      svgEl.innerHTML = cnt.map((c, i) => `<rect x="${i * bw}" y="${h - (c / ymax) * h}" width="${Math.max(1, bw - 1)}" height="${(c / ymax) * h}" fill="${G[g].color}" rx="1"/>`).join('')
        + `<text x="0" y="${h + 11}" font-size="9" fill="#8b91a5">≤${lo}</text><text x="${w}" y="${h + 11}" font-size="9" fill="#8b91a5" text-anchor="end">${Y1}</text>`;
    });
  }

  function groveCard(g) {
    const yrs = g.years ? `${g.years[0]}–${g.years[2]}` : '';
    return `<article class="grove-card" style="--gc:${g.color};--gcd:${g.ink}">
      <h4 data-fly-grove="${g.id}" title="Show on the map">${esc(g.name)}</h4>
      ${g.blurb ? `<p class="blurb">${esc(g.blurb)}</p>` : ''}
      <div class="gmeta"><span><b>${g.n}</b> papers</span><span>${yrs}${g.years ? ` · median ${g.years[1]}` : ''}</span></div>
      <svg class="spark" data-g="${g.id}" width="100%" height="42" preserveAspectRatio="none"></svg>
      <div class="chips">${g.kw.slice(0, 6).map(k => `<span class="chip">${esc(k)}</span>`).join('')}</div>
      <ol>${g.top.slice(0, 3).map(i => `<li><button data-open="${i}">${esc(trunc(P[i].t, 96))} <span class="yr">· ${esc(P[i].a[0] || '')} ${P[i].y || ''}</span></button></li>`).join('')}</ol>
    </article>`;
  }

  function buildChord() {
    const n = G.length;
    const M = D.flow.map((row, i) => row.map((v, j) => i === j ? 0 : v));
    const size = 1000, ir = 232, or = ir + 16;
    const svg = d3.select('#chord').attr('viewBox', `${-size / 2} ${-size / 2 + 20} ${size} ${size - 40}`);
    const chords = d3.chordDirected().padAngle(0.03).sortSubgroups(d3.descending).sortChords(d3.descending)(M);
    const arc = d3.arc().innerRadius(ir).outerRadius(or).cornerRadius(2);
    const ribbon = d3.ribbonArrow().radius(ir - 3).padAngle(1 / ir).headRadius(12);
    const tipEl = $('#chord-tip');
    const totalOut = M.map(r => d3.sum(r)), totalIn = d3.range(n).map(j => d3.sum(M, r => r[j]));
    const setTip = html => { tipEl.innerHTML = html; };
    const idle = () => setTip(`<b>${fmt(d3.sum(M.flat()))}</b><span>citations cross between districts. Hover a ribbon or a district.</span>`);
    idle();

    const rib = svg.append('g').selectAll('path').data(chords).join('path')
      .attr('d', ribbon).attr('fill', d => G[d.source.index].color).attr('fill-opacity', 0.82)
      .attr('stroke', '#ffffff').attr('stroke-width', 1.2)
      .style('transition', 'opacity .2s')
      .on('mouseenter', (e, d) => {
        rib.attr('opacity', x => x === d ? 1 : 0.07);
        const a = d.source.index, b = d.target.index;
        setTip(`<b>${M[a][b]}</b><span>citations from</span> <i style="color:${G[a].color}">${esc(G[a].name)}</i> <span>to</span> <i style="color:${G[b].color}">${esc(G[b].name)}</i>${M[b][a] ? `<br><span>${M[b][a]} go the other way</span>` : ''}`);
      })
      .on('mouseleave', () => { rib.attr('opacity', 1); idle(); });

    const grp = svg.append('g').selectAll('g').data(chords.groups).join('g');
    grp.append('path').attr('d', arc).attr('fill', d => G[d.index].color).style('cursor', 'pointer')
      .on('mouseenter', (e, d) => {
        rib.attr('opacity', x => x.source.index === d.index || x.target.index === d.index ? 1 : 0.05);
        setTip(`<i style="color:${G[d.index].color}">${esc(G[d.index].name)}</i><br><b>${totalOut[d.index]}</b><span>citations out to other districts, ${totalIn[d.index]} in. Click to fly there.</span>`);
      })
      .on('mouseleave', () => { rib.attr('opacity', 1); idle(); })
      .on('click', (e, d) => {
        document.getElementById('map').scrollIntoView({ behavior: REDUCE ? 'auto' : 'smooth' });
        if (S.mode === 'graph') exitGraph();
        select(null); S.focus = null; setFocus({ type: 'grove', id: d.index });
      });
    // horizontal two-line labels, relaxed so small neighbouring groves don't collide
    const lab = chords.groups.map(d => {
      const ang = (d.startAngle + d.endAngle) / 2 - Math.PI / 2;
      const side = Math.cos(ang) >= 0 ? 1 : -1;
      const lines = wrap2(G[d.index].name, 17);
      return { d, ang, side, lines, h: lines.length * 22 + 8, y: Math.sin(ang) * (or + 34) };
    });
    [-1, 1].forEach(side => {
      const arr = lab.filter(l => l.side === side).sort((a, b) => a.y - b.y);
      for (let it = 0; it < 120; it++) {
        for (let i = 1; i < arr.length; i++) {
          const ov = (arr[i - 1].y + arr[i - 1].h / 2 + arr[i].h / 2) - arr[i].y;
          if (ov > 0) { arr[i - 1].y -= ov / 2; arr[i].y += ov / 2; }
        }
      }
    });
    const rr = or + 30;
    lab.forEach(l => {
      const minX = Math.sqrt(Math.max(0, rr * rr - l.y * l.y));
      l.x = l.side * Math.max(Math.abs(Math.cos(l.ang)) * rr, minX, 26);
    });
    const lg = svg.append('g');
    lg.selectAll('path').data(lab).join('path')
      .attr('d', l => `M${Math.cos(l.ang) * (or + 3)},${Math.sin(l.ang) * (or + 3)} L${l.x - l.side * 5},${l.y}`)
      .attr('stroke', l => G[l.d.index].color).attr('stroke-opacity', 0.45).attr('fill', 'none');
    lab.forEach(l => {
      const t = lg.append('text').attr('x', l.x).attr('y', l.y)
        .attr('text-anchor', l.side > 0 ? 'start' : 'end')
        .attr('fill', G[l.d.index].label).attr('font-size', 19);
      l.lines.forEach((ln, i) => t.append('tspan').attr('x', l.x)
        .attr('dy', i === 0 ? (l.lines.length > 1 ? '-0.22em' : '0.35em') : '1.15em').text(ln));
    });
    const bb = svg.node().getBBox();
    svg.attr('viewBox', `${bb.x - 12} ${bb.y - 12} ${bb.width + 24} ${bb.height + 24}`);

    // busiest crossings (both directions summed)
    const pairs = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (M[i][j] + M[j][i] > 0) pairs.push([i, j, M[i][j] + M[j][i]]);
    pairs.sort((a, b) => b[2] - a[2]);
    $('#flow-list').innerHTML = pairs.slice(0, 7).map(([i, j, v]) => `
      <li><span class="fl"><span class="gdot" style="background:${G[i].color}"></span>${esc(G[i].name)} <span class="arrow">⇄</span> <span class="gdot" style="background:${G[j].color}"></span>${esc(G[j].name)}</span><span class="n">${v}</span></li>`).join('');
  }

  function buildBridges() {
    const deg = id => P[id].cit.length + citedBy[id].length;
    const cand = P.filter(p => deg(p.id) >= 4).sort((a, b) => b.br - a.br).slice(0, 6);
    $('#bridges').innerHTML = cand.map(p => {
      const comp = d3.rollups(p.nb.slice(0, 12), v => v.length, ([j]) => P[j].g).sort((a, b) => b[1] - a[1]);
      return `<div class="bridge" data-open="${p.id}">
        <div class="bt">${esc(p.t)}</div>
        <div class="bm">${esc(authorLine(p, 2))} · ${p.y || ''} · neighbours from ${comp.length} districts</div>
        <div class="bbar">${comp.map(([g, c]) => `<i style="flex:${c};background:${G[g].color}" title="${esc(G[g].name)}"></i>`).join('')}</div>
      </div>`;
    }).join('');
    $$('#bridges [data-open]').forEach(el => el.addEventListener('click', () => {
      document.getElementById('map').scrollIntoView({ behavior: REDUCE ? 'auto' : 'smooth' });
      if (S.mode === 'graph') exitGraph();
      select(+el.dataset.open, { fly: true });
    }));
  }

  function buildExternal(sel, list, verb, suffix) {
    const host = $(sel);
    const max = d3.max(list, e => e.n) || 1;
    let shown = 12;
    const render = () => {
      host.innerHTML = list.slice(0, shown).map((e, i) => {
        const col = e.g != null ? G[e.g].color : '#8b91a5';
        const link = e.doi ? `https://doi.org/${e.doi}` : `https://openalex.org/${e.oa}`;
        return `<li class="ext">
          <div class="rk">${i + 1}</div>
          <div>
            <a class="et" href="${esc(link)}" target="_blank" rel="noopener">${esc(e.t)}</a>
            <div class="em">${esc(e.a.slice(0, 3).join(', '))}${e.a.length > 3 ? ' et al.' : ''} · ${e.y || ''}${e.v ? ' · <i>' + esc(trunc(e.v, 50)) + '</i>' : ''}</div>
            <div class="ebar">${verb} <b>${e.n}</b> ${suffix}
              <span class="track"><span class="fill" style="display:block;width:${(e.n / max) * 100}%;background:${col}"></span></span>
              <button class="btn show" data-i="${i}">Place on map</button></div>
          </div></li>`;
      }).join('') + (shown < list.length ? `<li style="list-style:none"><button class="btn more-btn">Show all ${list.length}</button></li>` : '');
      $$('[data-i]', host).forEach(b => b.addEventListener('click', () => placeGhost(list[+b.dataset.i])));
      $('.more-btn', host)?.addEventListener('click', () => { shown = list.length; render(); });
    };
    render();
  }

  function wireNav() {
    const links = $$('.topbar nav a');
    const secs = links.map(a => document.querySelector(a.getAttribute('href')));
    const io = new IntersectionObserver(entries => {
      entries.forEach(en => {
        if (en.isIntersecting) links.forEach(a => a.classList.toggle('active', a.getAttribute('href') === '#' + en.target.id));
      });
    }, { rootMargin: '-45% 0px -50% 0px' });
    secs.forEach(s => s && io.observe(s));
  }
  // ------------------------------------------------------------------ page motion
  function countUp(els) {
    if (REDUCE) return;
    els.forEach((el, i) => {
      const txt = el.textContent.trim();
      if (!/^[\d,]+$/.test(txt)) return;
      const target = +txt.replace(/,/g, '');
      const t0 = performance.now() + i * 90, dur = 1500;
      el.textContent = '0';
      const tick = now => {
        const t = clamp((now - t0) / dur, 0, 1);
        el.textContent = fmt(Math.round(target * (1 - Math.pow(1 - t, 4))));
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  // sections ease up into place the first time they scroll into view
  function wireReveal() {
    if (REDUCE || !('IntersectionObserver' in window)) return;
    const groups = [
      'section.block .kicker', 'section.block h2.sec', 'section.block .sec-lede',
      '.region-head', '.grove-card', '.chord-wrap', '.flow-list li', '.bridge', '.ext', '.how-step', 'pre.code',
    ];
    const els = $$(groups.join(','));
    const io = new IntersectionObserver(entries => {
      entries.forEach(en => {
        if (!en.isIntersecting) return;
        const el = en.target;
        io.unobserve(el);
        el.classList.add('in');
        setTimeout(() => { el.classList.remove('reveal', 'in'); el.style.removeProperty('--ri'); }, 1700);
      });
    }, { rootMargin: '0px 0px -8% 0px' });
    els.forEach(el => {
      const sib = el.parentElement ? [...el.parentElement.children].indexOf(el) : 0;
      el.style.setProperty('--ri', Math.min(sib, 8));
      el.classList.add('reveal');
      io.observe(el);
    });
  }

})();
