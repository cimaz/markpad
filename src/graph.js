'use strict';

/* Galaxy link map — the notes of a folder as stars in 3D space.
 *
 * No external libraries: a 3D force layout (Fruchterman-Reingold repulsion
 * through a uniform spatial grid, spring attraction along links, gravity to
 * the centre plus a mild flattening force that settles the cloud into a disc)
 * rendered with a hand-rolled perspective camera on a 2D canvas.
 *
 * The camera orbits a world-space target and eases towards a goal, so
 * dragging, zooming and "Locate" read as flying through the galaxy rather
 * than as jumps. Everything else around the stars — the far starfield, the
 * nebulae, the dust — is deterministic, so the same vault always looks the
 * same.
 *
 * createGraphView(canvas, { onOpen }) -> controller
 */

function createGraphView(canvas, { onOpen } = {}) {
  const ctx = canvas.getContext('2d');

  // ---------------------------------------------------------------- state --
  let nodes = [];             // { id, label, x, y, z, vx, vy, vz, r, deg, path, … }
  let links = [];             // { a, b }  (indices into nodes)
  let byId = new Map();
  let adjacency = new Map();  // id -> Set(id)
  let order = [];             // node indices, re-sorted far -> near each frame

  let alpha = 0;              // simulation "heat"; 0 = settled
  let raf = null;
  let hovered = null, selected = null, activeId = null;
  let dragNode = null, orbiting = false, panning = false;
  let pointer = { x: 0, y: 0, downX: 0, downY: 0, moved: false };
  let clock = 0;              // seconds since the view was created
  let lastFrame = performance.now();
  let idle = 0;               // seconds since the last interaction

  // Camera: a target point in the galaxy, two angles around it, a distance.
  const cam  = { x: 0, y: 0, z: 0, yaw: 0.6, pitch: 0.34, dist: 1200 };
  const goal = { x: 0, y: 0, z: 0, yaw: 0.6, pitch: 0.34, dist: 1200 };
  const FOV = 1.05;
  const NEAR = 24;
  let focal = 800;
  let cy = 1, sy = 0, cp = 1, sp = 0;

  // Tuned for readable clusters at a typical vault size.
  const IDEAL = 70;        // preferred link length
  const CUTOFF = 250;      // ignore repulsion past this distance
  const SPRING = 0.020;
  const GRAVITY = 0.013;
  const FLATTEN = 0.030;   // extra pull on z — turns the ball into a disc
  const DAMPING = 0.82;
  const CELL = CUTOFF / 2;

  // --------------------------------------------------------------- colours --
  // Deep space, whatever the app theme is: the map is a window, not a page.
  const SPACE_TOP = '#070a16';
  const SPACE_BOTTOM = '#02030a';

  // Star classes, warm to cool. Index picked per note from its id hash.
  const PALETTE = [
    [205, 226, 255],   // blue-white
    [255, 255, 255],   // white
    [255, 223, 178],   // warm
    [176, 232, 255],   // cyan
    [223, 203, 255]    // violet
  ];
  const sprites = PALETTE.map(() => null);

  let colors = readColors();
  function readColors() {
    const cs = getComputedStyle(document.body);
    const v = (name, fallback) => (cs.getPropertyValue(name).trim() || fallback);
    return {
      active: v('--accent', '#4f8cff'),
      edgeHot: v('--graph-edge-hot', '#8ab6ff'),
      text: '#eef2ff',
      textDim: 'rgba(197, 209, 240, 0.72)'
    };
  }

  function makeSprite(i) {
    const [r, g, b] = PALETTE[i];
    const S = 128, c = document.createElement('canvas');
    c.width = c.height = S;
    const g2 = c.getContext('2d');
    const grad = g2.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grad.addColorStop(0.00, 'rgba(' + r + ',' + g + ',' + b + ',1)');
    grad.addColorStop(0.06, 'rgba(' + r + ',' + g + ',' + b + ',0.72)');
    grad.addColorStop(0.16, 'rgba(' + r + ',' + g + ',' + b + ',0.28)');
    grad.addColorStop(0.38, 'rgba(' + r + ',' + g + ',' + b + ',0.07)');
    grad.addColorStop(1.00, 'rgba(' + r + ',' + g + ',' + b + ',0)');
    g2.fillStyle = grad;
    g2.fillRect(0, 0, S, S);
    return c;
  }
  function sprite(i) {
    if (!sprites[i]) sprites[i] = makeSprite(i);
    return sprites[i];
  }

  // ------------------------------------------------------------ deterministic
  // Same vault -> same galaxy every time, so the map does not reshuffle on
  // every refresh.
  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) / 4294967295;
  }

  // ------------------------------------------------------------- backdrop --
  // A panoramic starfield behind everything else. It is pinned to the camera's
  // yaw and pitch instead of to world space, so it reads as a sky at infinity:
  // turning the camera sweeps along it, flying through the galaxy does not
  // move it at all. The image wraps horizontally, so a full turn is seamless.
  const SKY_SPAN = 2.0;    // viewport widths the panorama is stretched across
  const SKY_DIM = 0.60;    // how far it is pulled back towards black
  const skyImage = new Image();
  let skyReady = false;
  skyImage.onload = () => { skyReady = true; start(); };
  skyImage.src = 'assets/space.jpg';

  // ------------------------------------------------------- sky and nebulae --
  // Far stars sit on a thick shell well outside the graph, so they shift with
  // parallax as the camera flies but never collide with a note.
  const stars = [];
  (function buildSky() {
    let seed = 20261219;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 1100; i++) {
      const u = rnd() * 2 - 1;
      const a = rnd() * Math.PI * 2;
      const s = Math.sqrt(1 - u * u);
      const rr = 2200 + rnd() * 11000;
      const tint = rnd();
      const c = tint < 0.70 ? [226, 234, 255]
        : tint < 0.85 ? [255, 228, 196]
        : tint < 0.95 ? [190, 226, 255]
        : [255, 206, 206];
      stars.push({
        x: Math.cos(a) * s * rr,
        y: u * rr * 0.72,
        z: Math.sin(a) * s * rr,
        m: 0.25 + rnd() * 0.95,                       // magnitude
        tw: rnd() * Math.PI * 2,                      // twinkle phase
        ts: 0.6 + rnd() * 2.2,                        // twinkle speed
        css: 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')'
      });
    }
  })();

  // Coloured gas, drawn additively behind the stars.
  const nebulae = [
    { x: -620, y: -200, z: -520, r: 1700, c: [ 78,  58, 186] },
    { x:  700, y:  240, z:  420, r: 1900, c: [ 22, 104, 178] },
    { x:  -90, y:  330, z:  860, r: 1400, c: [148,  44, 136] },
    { x:  340, y: -380, z: -900, r: 1600, c: [ 26, 134, 150] },
    { x:    0, y:    0, z:    0, r:  620, c: [ 60,  84, 170] }   // core haze
  ];

  // ------------------------------------------------------------------ data --
  function setData(graph) {
    const prev = new Map(nodes.map((n) => [n.id, n]));
    const count = graph.nodes.length;
    const spread = Math.max(220, Math.sqrt(count) * 58);

    nodes = graph.nodes.map((n) => {
      const keep = prev.get(n.id);
      // Start on one of three spiral arms: the layout reshapes this, but the
      // bias survives enough to keep the disc from looking like a blob.
      const t = hash(n.id);
      const arm = Math.floor(hash(n.id + '#a') * 3);
      const ang = arm * (Math.PI * 2 / 3) + t * 2.8 + (hash(n.id + '#j') - 0.5) * 0.6;
      const rr = spread * (0.12 + 0.88 * t);
      const deg = n.out + n.in;
      return {
        id: n.id,
        label: n.label,
        path: n.path,
        dir: n.dir,
        out: n.out,
        in: n.in,
        deg,
        x: keep ? keep.x : Math.cos(ang) * rr,
        y: keep ? keep.y : (hash(n.id + '#y') - 0.5) * spread * 0.22,
        z: keep ? keep.z : Math.sin(ang) * rr,
        vx: 0, vy: 0, vz: 0,
        r: 2.6 + Math.sqrt(deg) * 2.4,
        pal: deg === 0 ? 0 : Math.floor(hash(n.id + '#c') * PALETTE.length) % PALETTE.length,
        tw: hash(n.id + '#t') * Math.PI * 2,
        sx: 0, sy: 0, sd: 0, sk: 0, vis: false
      };
    });

    byId = new Map(nodes.map((n, i) => [n.id, i]));
    order = nodes.map((_, i) => i);
    links = [];
    adjacency = new Map(nodes.map((n) => [n.id, new Set()]));
    for (const e of graph.edges) {
      const a = byId.get(e.source), b = byId.get(e.target);
      if (a === undefined || b === undefined) continue;
      links.push({ a, b });
      adjacency.get(e.source).add(e.target);
      adjacency.get(e.target).add(e.source);
    }

    hovered = selected = null;

    // Pre-warm the layout before the first paint. Without this, fit() would
    // frame the initial spiral rather than the shape the graph settles into,
    // and the galaxy would visibly explode outwards as it appeared.
    alpha = 1;
    const warm = nodes.length > 800 ? 120 : 260;
    for (let i = 0; i < warm; i++) tick();
    alpha = 0.05;              // barely-there residual motion; already settled
    start();
  }

  // ------------------------------------------------------------ simulation --
  function tick() {
    if (!nodes.length) return;

    // Bucket nodes so repulsion only looks at nearby cells.
    const grid = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const key = Math.round(n.x / CELL) + ',' + Math.round(n.y / CELL) + ',' + Math.round(n.z / CELL);
      let bucket = grid.get(key);
      if (!bucket) grid.set(key, (bucket = []));
      bucket.push(i);
    }

    const k2 = IDEAL * IDEAL;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const gx0 = Math.round(n.x / CELL), gy0 = Math.round(n.y / CELL), gz0 = Math.round(n.z / CELL);
      for (let gx = gx0 - 1; gx <= gx0 + 1; gx++) {
        for (let gy = gy0 - 1; gy <= gy0 + 1; gy++) {
          for (let gz = gz0 - 1; gz <= gz0 + 1; gz++) {
            const bucket = grid.get(gx + ',' + gy + ',' + gz);
            if (!bucket) continue;
            for (const j of bucket) {
              if (j === i) continue;
              const m = nodes[j];
              let dx = n.x - m.x, dy = n.y - m.y, dz = n.z - m.z;
              let d2 = dx * dx + dy * dy + dz * dz;
              if (d2 > CUTOFF * CUTOFF) continue;
              if (d2 < 0.01) {            // exactly overlapping: nudge apart
                dx = (hash(n.id + j) - 0.5) * 0.5;
                dy = (hash(m.id + i) - 0.5) * 0.5;
                dz = (hash(n.id + '#' + j) - 0.5) * 0.5;
                d2 = dx * dx + dy * dy + dz * dz + 0.01;
              }
              const d = Math.sqrt(d2);
              const f = k2 / d2;          // Fruchterman-Reingold repulsion
              n.vx += (dx / d) * f;
              n.vy += (dy / d) * f;
              n.vz += (dz / d) * f;
            }
          }
        }
      }
    }

    for (const l of links) {
      const a = nodes[l.a], b = nodes[l.b];
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const d = Math.hypot(dx, dy, dz) || 0.01;
      const f = (d - IDEAL) * SPRING;
      const ux = (dx / d) * f, uy = (dy / d) * f, uz = (dz / d) * f;
      a.vx += ux; a.vy += uy; a.vz += uz;
      b.vx -= ux; b.vy -= uy; b.vz -= uz;
    }

    for (const n of nodes) {
      n.vx -= n.x * GRAVITY;
      n.vy -= n.y * (GRAVITY + FLATTEN);   // the disc lies in the x/z plane
      n.vz -= n.z * GRAVITY;
      if (n === dragNode) { n.vx = n.vy = n.vz = 0; continue; }
      n.vx *= DAMPING; n.vy *= DAMPING; n.vz *= DAMPING;
      // Clamp so a dense cluster cannot explode on the first few frames.
      const speed = Math.hypot(n.vx, n.vy, n.vz);
      const max = 30;
      if (speed > max) {
        const s = max / speed;
        n.vx *= s; n.vy *= s; n.vz *= s;
      }
      n.x += n.vx * alpha;
      n.y += n.vy * alpha;
      n.z += n.vz * alpha;
    }

    alpha *= 0.986;
    if (alpha < 0.004) alpha = 0;
  }

  // -------------------------------------------------------------- camera ---
  function updateCam() {
    cy = Math.cos(cam.yaw); sy = Math.sin(cam.yaw);
    cp = Math.cos(cam.pitch); sp = Math.sin(cam.pitch);
  }

  // World -> camera space. The rows of this rotation are the camera's own
  // axes in world coordinates, which is what dragging and panning need.
  function camX(dx, dy, dz) { return cy * dx - sy * dz; }
  function camY(dx, dy, dz) { return -sy * sp * dx + cp * dy - cy * sp * dz; }
  function camZ(dx, dy, dz) { return cp * sy * dx + sp * dy + cp * cy * dz; }
  const rowX = () => [cy, 0, -sy];
  const rowY = () => [-sy * sp, cp, -cy * sp];

  /** Project a world point; writes into `out` and returns it, or null if behind. */
  function project(x, y, z, w, h, out) {
    const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
    const X = camX(dx, dy, dz);
    const Y = camY(dx, dy, dz);
    const Z = camZ(dx, dy, dz) + cam.dist;
    if (Z < NEAR) return null;
    const k = focal / Z;
    out.sx = w / 2 + X * k;
    out.sy = h / 2 + Y * k;
    out.sd = Z;
    out.sk = k;
    return out;
  }

  /** Screen pixels -> a world offset on the plane facing the camera at `depth`. */
  function screenToWorld(dxPx, dyPx, depth) {
    const s = depth / focal;
    const rx = rowX(), ry = rowY();
    return [
      (dxPx * s) * rx[0] + (dyPx * s) * ry[0],
      (dxPx * s) * rx[1] + (dyPx * s) * ry[1],
      (dxPx * s) * rx[2] + (dyPx * s) * ry[2]
    ];
  }

  // --------------------------------------------------------------- drawing --
  const tmp = { sx: 0, sy: 0, sd: 0, sk: 0 };

  /** The photographic sky, or a plain gradient until it has loaded. */
  function drawBackdrop(w, h) {
    if (!skyReady || !skyImage.naturalWidth) {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, SPACE_TOP);
      grad.addColorStop(1, SPACE_BOTTOM);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      return;
    }

    const ratio = skyImage.naturalHeight / skyImage.naturalWidth;
    // Wide enough for SKY_SPAN screenfuls, but never shorter than the pane.
    // Whole pixels: two copies of the strip have to abut exactly, or the join
    // shows up as a hairline every time the wrap crosses the view.
    const panW = Math.round(Math.max(w * SKY_SPAN, h / ratio));
    const panH = Math.round(panW * ratio);
    const perRad = panW / (Math.PI * 2);   // one full turn = one full panorama

    // Yaw scrolls the strip sideways and wraps; pitch slides it the other way,
    // clamped so an edge of the image can never come into view.
    const off = (((cam.yaw * perRad) % panW) + panW) % panW;
    const y = Math.round(Math.max(h - panH, Math.min(0, (h - panH) / 2 - cam.pitch * perRad)));
    let x = Math.round(w / 2 - off);
    while (x > 0) x -= panW;
    for (; x < w; x += panW) ctx.drawImage(skyImage, x, y, panW, panH);

    // Hold the photo back so the notes, links and labels stay the brightest
    // things on screen.
    ctx.fillStyle = 'rgba(4, 6, 16, ' + SKY_DIM + ')';
    ctx.fillRect(0, 0, w, h);
  }

  function drawSky(w, h) {
    drawBackdrop(w, h);

    ctx.globalCompositeOperation = 'lighter';

    // Nebulae first, so the stars burn through them.
    for (const neb of nebulae) {
      if (!project(neb.x, neb.y, neb.z, w, h, tmp)) continue;
      const r = neb.r * tmp.sk;
      if (r < 8 || tmp.sx < -r * 1.5 || tmp.sx > w + r * 1.5 || tmp.sy < -r * 1.5 || tmp.sy > h + r * 1.5) continue;
      const [cr, cg, cb] = neb.c;
      const g = ctx.createRadialGradient(tmp.sx, tmp.sy, 0, tmp.sx, tmp.sy, r);
      g.addColorStop(0, 'rgba(' + cr + ',' + cg + ',' + cb + ',0.16)');
      g.addColorStop(0.45, 'rgba(' + cr + ',' + cg + ',' + cb + ',0.055)');
      g.addColorStop(1, 'rgba(' + cr + ',' + cg + ',' + cb + ',0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(tmp.sx, tmp.sy, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Far starfield.
    for (const s of stars) {
      if (!project(s.x, s.y, s.z, w, h, tmp)) continue;
      if (tmp.sx < -4 || tmp.sx > w + 4 || tmp.sy < -4 || tmp.sy > h + 4) continue;
      const twinkle = 0.72 + 0.28 * Math.sin(clock * s.ts + s.tw);
      const a = Math.min(1, s.m * twinkle * Math.min(1.6, 0.35 + tmp.sk * 420));
      if (a < 0.02) continue;
      const size = a > 0.75 ? 2 : 1;
      ctx.globalAlpha = a;
      ctx.fillStyle = s.css;
      ctx.fillRect(tmp.sx - size / 2, tmp.sy - size / 2, size, size);
    }

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    focal = (h / 2) / Math.tan(FOV / 2);

    updateCam();
    drawSky(w, h);
    if (!nodes.length) return;

    // Project once per frame; everything below reads the cached coordinates.
    for (const n of nodes) n.vis = !!project(n.x, n.y, n.z, w, h, n);

    const focus = hovered || selected;
    const near = focus ? adjacency.get(focus.id) : null;
    const isNear = (n) => !focus || n === focus || near.has(n.id);

    ctx.globalCompositeOperation = 'lighter';

    // Links, as thin filaments of light. Far ones fade into the dust.
    ctx.lineWidth = 1;
    for (const l of links) {
      const a = nodes[l.a], b = nodes[l.b];
      if (!a.vis || !b.vis) continue;
      const hot = focus && (a === focus || b === focus);
      if (focus && !hot) continue;              // dimmed links in the pass below
      const fade = Math.min(1, 240 / Math.max(1, (a.sd + b.sd) / 2 * 0.35));
      ctx.strokeStyle = hot ? colors.edgeHot : 'rgba(132, 166, 235, 0.55)';
      ctx.globalAlpha = (hot ? 0.95 : 0.34) * (0.25 + 0.75 * fade);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();
    }
    if (focus) {                                 // faint context behind the focus
      ctx.strokeStyle = 'rgba(120, 150, 215, 0.5)';
      ctx.globalAlpha = 0.10;
      ctx.beginPath();
      for (const l of links) {
        const a = nodes[l.a], b = nodes[l.b];
        if (!a.vis || !b.vis || a === focus || b === focus) continue;
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Stars, far to near, so the near ones bloom over the rest.
    order.sort((i, j) => nodes[j].sd - nodes[i].sd);
    for (const i of order) {
      const n = nodes[i];
      if (!n.vis) continue;
      if (n.sx < -60 || n.sx > w + 60 || n.sy < -60 || n.sy > h + 60) continue;
      const lit = isNear(n);
      // `size` is how big the note would be as a disc; a star keeps a small,
      // intense core and spends the rest of that size on its bloom, so flying
      // close makes it blaze rather than swell into a grey circle.
      const size = n.r * n.sk;
      const core = Math.max(0.5, Math.min(3.4, 0.7 + size * 0.24));
      const pulse = 0.88 + 0.12 * Math.sin(clock * 1.4 + n.tw);
      // Stars behind the centre of the disc sit deeper than the camera target.
      const depth = Math.max(0.35, Math.min(1, 1.25 - (n.sd / Math.max(1, cam.dist)) * 0.55));
      const bright = (lit ? 1 : 0.2) * pulse * depth * (n.deg === 0 ? 0.55 : 1);

      // Halo
      let glow = Math.max(3, Math.min(size * 4.5, 9 + size * 1.8)) * (n === focus ? 1.7 : n.id === activeId ? 1.5 : 1);
      if (!lit) glow *= 0.45;
      const img = sprite(n === focus ? 3 : n.pal);
      ctx.globalAlpha = Math.min(1, bright * (n === focus || n.id === activeId ? 1 : 0.8));
      ctx.drawImage(img, n.sx - glow, n.sy - glow, glow * 2, glow * 2);

      // Core
      ctx.globalAlpha = Math.min(1, bright * 0.9 + 0.1);
      ctx.fillStyle = n === focus ? '#ffffff'
        : n.id === activeId ? colors.active
        : 'rgba(255,255,255,0.95)';
      ctx.beginPath();
      ctx.arc(n.sx, n.sy, core, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // The open note keeps its ring, so it is findable in the crowd.
    if (activeId !== null) {
      const i = byId.get(activeId);
      const n = i === undefined ? null : nodes[i];
      if (n && n.vis) {
        const ring = Math.max(5, Math.min(26, n.r * n.sk * 0.9));
        ctx.strokeStyle = colors.active;
        ctx.globalAlpha = 0.9;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(n.sx, n.sy, ring + 5 + Math.sin(clock * 2) * 1.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // Labels — only when there is room, so the sky never turns into soup.
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 4;
    // Nearest first, with a budget: a big vault would otherwise bury its own
    // sky in text, and the threshold rises with how crowded the view is.
    const labelMin = 3.1 + Math.min(7, nodes.length / 140);
    let budget = 120;
    for (let oi = order.length - 1; oi >= 0; oi--) {
      const n = nodes[order[oi]];
      if (!n.vis) continue;
      const lit = isNear(n);
      const core0 = n.r * n.sk;
      const always = n === focus || n.id === activeId;
      const show = always || (lit && core0 > labelMin && n.sd < cam.dist * 1.1 && budget > 0);
      if (!show) continue;
      if (!always && --budget < 0) continue;
      if (n.sx < -80 || n.sx > w + 80 || n.sy < -40 || n.sy > h + 40) continue;
      const off = Math.max(4, Math.min(22, n.r * n.sk * 0.8));
      ctx.fillStyle = (n === focus || n.id === activeId) ? colors.text : colors.textDim;
      ctx.globalAlpha = n === focus || n.id === activeId ? 1 : Math.min(0.9, 0.25 + core0 * 0.22);
      ctx.fillText(n.label, n.sx, n.sy + off + 4);
    }
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }

  // The galaxy breathes: stars twinkle and the view drifts, so the loop runs
  // while the pane is on screen and parks itself the moment it is hidden.
  function frame() {
    const now = performance.now();
    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    lastFrame = now;
    clock += dt;

    if (!canvas.clientWidth || canvas.offsetParent === null) { raf = null; return; }

    if (alpha > 0) tick();

    // A slow turn while nothing is being touched, as if coasting past.
    if (!dragNode && !orbiting && !panning) {
      idle += dt;
      if (idle > 1.2) goal.yaw += dt * 0.035;
    }

    // Ease towards the goal — this is what makes flight feel like flight.
    const e = 1 - Math.pow(0.0001, dt);
    cam.x += (goal.x - cam.x) * e;
    cam.y += (goal.y - cam.y) * e;
    cam.z += (goal.z - cam.z) * e;
    cam.yaw += (goal.yaw - cam.yaw) * e;
    cam.pitch += (goal.pitch - cam.pitch) * e;
    cam.dist += (goal.dist - cam.dist) * e;

    draw();
    raf = requestAnimationFrame(frame);
  }
  function start() {
    lastFrame = performance.now();
    if (raf === null) raf = requestAnimationFrame(frame);
  }
  const invalidate = start;

  new ResizeObserver(() => invalidate()).observe(canvas);

  // ---------------------------------------------------------- interaction --
  function nodeAt(px, py) {
    let best = null, bestD = Infinity;
    for (const n of nodes) {
      if (!n.vis) continue;
      const r = Math.max(4, n.r * n.sk) + 7;
      const d = Math.hypot(n.sx - px, n.sy - py);
      if (d < r && n.sd < bestD) { best = n; bestD = n.sd; }
    }
    return best;
  }

  function localPoint(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  canvas.addEventListener('mousedown', (e) => {
    const p = localPoint(e);
    pointer.downX = p.x; pointer.downY = p.y; pointer.moved = false;
    idle = 0;
    const n = nodeAt(p.x, p.y);
    if (n) { dragNode = n; alpha = Math.max(alpha, 0.35); }
    else if (e.shiftKey || e.button === 1) panning = true;
    else orbiting = true;
    canvas.style.cursor = n ? 'grabbing' : panning ? 'move' : 'grabbing';
    invalidate();
  });

  window.addEventListener('mousemove', (e) => {
    const p = localPoint(e);
    const dx = p.x - pointer.x, dy = p.y - pointer.y;
    pointer.x = p.x; pointer.y = p.y;
    if (Math.hypot(p.x - pointer.downX, p.y - pointer.downY) > 4) pointer.moved = true;

    if (dragNode) {
      // Slide the star across the plane that faces the camera.
      const [wx, wy, wz] = screenToWorld(dx, dy, dragNode.sd);
      dragNode.x += wx; dragNode.y += wy; dragNode.z += wz;
      alpha = Math.max(alpha, 0.25);
      idle = 0;
      invalidate();
    } else if (panning) {
      const [wx, wy, wz] = screenToWorld(-dx, -dy, cam.dist);
      goal.x += wx; goal.y += wy; goal.z += wz;
      idle = 0;
      invalidate();
    } else if (orbiting) {
      goal.yaw += dx * 0.006;
      goal.pitch = Math.max(-1.35, Math.min(1.35, goal.pitch + dy * 0.006));
      idle = 0;
      invalidate();
    } else {
      const inside = p.x >= 0 && p.y >= 0 && p.x <= canvas.clientWidth && p.y <= canvas.clientHeight;
      const n = inside ? nodeAt(p.x, p.y) : null;
      if (n !== hovered) {
        hovered = n;
        canvas.style.cursor = n ? 'pointer' : 'default';
        invalidate();
      }
    }
  });

  window.addEventListener('mouseup', () => {
    if (dragNode && !pointer.moved) {
      selected = selected === dragNode ? null : dragNode;   // click = focus
    } else if ((orbiting || panning) && !pointer.moved) {
      selected = null;                                      // click empty space = clear
    }
    dragNode = null; orbiting = panning = false;
    canvas.style.cursor = hovered ? 'pointer' : 'default';
    invalidate();
  });

  canvas.addEventListener('dblclick', (e) => {
    const p = localPoint(e);
    const n = nodeAt(p.x, p.y);
    if (n && onOpen) onOpen(n);
  });

  // Scroll flies in and out along the line of sight.
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = Math.exp(e.deltaY * 0.0016);
    goal.dist = Math.min(24000, Math.max(60, goal.dist * factor));
    idle = 0;
    invalidate();
  }, { passive: false });

  // -------------------------------------------------------------- controls --
  /** Frame the whole galaxy. */
  function fit(padding = 60) {
    if (!nodes.length) return;
    let cx = 0, cyy = 0, cz = 0;
    for (const n of nodes) { cx += n.x; cyy += n.y; cz += n.z; }
    cx /= nodes.length; cyy /= nodes.length; cz /= nodes.length;
    let rad = 0;
    for (const n of nodes) rad = Math.max(rad, Math.hypot(n.x - cx, n.y - cyy, n.z - cz) + n.r * 3);
    goal.x = cx; goal.y = cyy; goal.z = cz;
    goal.pitch = 0.34;
    goal.dist = Math.max(200, (rad + padding) / Math.tan(FOV / 2) * 0.72);
    invalidate();
  }

  return {
    setData,
    fit,
    redraw: () => invalidate(),
    reheat() { alpha = 1; start(); },
    setActive(id) { activeId = id; invalidate(); },
    focusNode(id) {
      const i = byId.get(id);
      if (i === undefined) return false;
      const n = nodes[i];
      selected = n;
      // Ease the camera over to that star instead of snapping to it.
      goal.x = n.x; goal.y = n.y; goal.z = n.z;
      goal.dist = Math.min(goal.dist, 420);
      idle = 0;
      invalidate();
      return true;
    },
    refreshTheme() { colors = readColors(); invalidate(); },
    get count() { return nodes.length; },
    destroy() { if (raf !== null) cancelAnimationFrame(raf); raf = null; }
  };
}

window.createGraphView = createGraphView;
