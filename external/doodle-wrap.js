// Doodle-wrap: lets a reader draw on any PreTeXt page with the ink causing the surrounding
// text to re-wrap around it, instead of sitting on top of the text. Loaded globally on every
// page via html.js.extra in project.ptx.
//
// This does NOT use CSS shape-outside/float. That was the first implementation, and it broke
// down as soon as doodles got dense: a float always starts flush against its container's edge
// (there's no way to position it elsewhere without that edge-to-position span becoming part of
// its collision footprint), so two same-side floats anywhere near each other in the DOM get
// shoved apart by the browser regardless of where their own ink actually is — the invisible
// wrap box drifts away from the visible canvas ink. That's fine for a couple of widely spaced
// doodles but falls apart for real scribbling.
//
// Instead: each paragraph's text is tokenized into words once, and on every doodle change we
// lay it out ourselves — line by line, computing which horizontal segments of that line are
// free of ink by checking every current stroke's outline against that line's vertical band
// (the shape-outside per-scanline idea, just computed explicitly per line instead of
// continuously), then packing words into whatever segments are free. Multiple overlapping or
// densely clustered shapes are handled correctly because there's no float collision system
// involved — segments are just a plain interval computation.
//
// No build step: perfect-freehand is pulled from a CDN via a dynamic import, which works even
// in a plain (non type="module") <script> tag — only *static* import declarations require a
// module context.
(async () => {
  const CONTENT_SELECTOR = '#ptx-content';
  const PARAGRAPH_SELECTOR = '.para';
  const content = document.querySelector(CONTENT_SELECTOR);
  if (!content || !content.querySelector(PARAGRAPH_SELECTOR)) return; // not a content page (e.g. index/frontmatter shell)

  let getStroke;
  try {
    ({ getStroke } = await import('https://esm.sh/perfect-freehand@1.2.3'));
  } catch {
    return; // offline or CDN blocked — fail silently, page still works normally
  }

  const STROKE_BASE = { thinning: 0.6, smoothing: 0.5, streamline: 0.5, last: true };
  const STORAGE_KEY = `doodle-wrap:${location.pathname}`;
  const TOOLBAR_VISIBLE_KEY = 'doodle-wrap:toolbar-visible';
  const SHAPE_MARGIN = 10;

  function outlineOf(points, size) {
    return getStroke(points, { ...STROKE_BASE, size });
  }

  function debounce(fn, ms) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  // ---------- text layout engine ----------

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');

  function measureWidth(text, fontFamily, fontSize, italic) {
    measureCtx.font = `${italic ? 'italic ' : ''}${fontSize}px ${fontFamily}`;
    return measureCtx.measureText(text).width;
  }

  // Flattens a paragraph's mixed text/<em> content into a single stream of {ch, italic}, then
  // splits on whitespace into tokens. A token is an array of {text, italic} segments rather
  // than a single string, because punctuation glued directly against an <em> run (e.g. the
  // comma in "<em>A</em>,") must stay part of the same token with no space inserted, while
  // still rendering the italic and non-italic parts separately.
  function tokenize(el) {
    const stream = [];
    (function walk(node, italic) {
      if (node.nodeType === Node.TEXT_NODE) {
        for (const ch of node.textContent) stream.push({ ch, italic });
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.classList && node.classList.contains('autopermalink')) return;
        const isEm = node.tagName === 'EM' || node.tagName === 'I';
        for (const child of node.childNodes) walk(child, italic || isEm);
      }
    })(el, false);

    const tokens = [];
    let current = null;
    let currentSeg = null;
    for (const { ch, italic } of stream) {
      if (/\s/.test(ch)) {
        if (current) { tokens.push(current); current = null; currentSeg = null; }
        continue;
      }
      if (!current) { current = []; currentSeg = null; }
      if (!currentSeg || currentSeg.italic !== italic) {
        currentSeg = { text: '', italic };
        current.push(currentSeg);
      }
      currentSeg.text += ch;
    }
    if (current) tokens.push(current);
    return tokens;
  }

  function tokenWidth(token, fontFamily, fontSize) {
    let w = 0;
    for (const seg of token) w += measureWidth(seg.text, fontFamily, fontSize, seg.italic);
    return w;
  }

  // The horizontal extent one shape's outline occupies within the line band [y0, y1], in the
  // same local coordinate space as the outline points. Includes linear interpolation where an
  // outline edge crosses the band boundary, so a diagonal stroke gets a snug per-line fit
  // instead of its full bounding-box width on every line it touches.
  function shapeSpanInBand(outline, y0, y1) {
    let minX = Infinity;
    let maxX = -Infinity;
    const n = outline.length;
    for (let i = 0; i < n; i++) {
      const [ax, ay] = outline[i];
      const [bx, by] = outline[(i + 1) % n];
      if (ay >= y0 && ay <= y1) {
        if (ax < minX) minX = ax;
        if (ax > maxX) maxX = ax;
      }
      for (const yb of [y0, y1]) {
        if ((ay - yb) * (by - yb) < 0) {
          const t = (yb - ay) / (by - ay);
          const ix = ax + t * (bx - ax);
          if (ix < minX) minX = ix;
          if (ix > maxX) maxX = ix;
        }
      }
    }
    if (minX > maxX) return null;
    return [minX - SHAPE_MARGIN, maxX + SHAPE_MARGIN];
  }

  // Free horizontal segments on one line, given every shape's occupied span on that line.
  function availableSegments(y0, y1, width, shapes) {
    const occupied = [];
    for (const s of shapes) {
      const span = shapeSpanInBand(s.outline, y0, y1);
      if (span) occupied.push(span);
    }
    occupied.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [a, b] of occupied) {
      if (merged.length && a <= merged[merged.length - 1][1]) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
      } else {
        merged.push([a, b]);
      }
    }
    const segments = [];
    let cursor = 0;
    for (const [a, b] of merged) {
      if (a > cursor) segments.push([cursor, a]);
      cursor = Math.max(cursor, b);
    }
    if (cursor < width) segments.push([cursor, width]);
    return segments.filter(([a, b]) => b - a > 1);
  }

  // Greedy line-breaking: walk the free segments of each successive line, packing words in
  // left to right, moving to the next segment (still the same line) when one runs out of
  // room, or to the next line once every segment on this one is exhausted. A word only goes
  // into a segment if it actually fits — even the first word of a segment is skipped (deferred
  // to the next segment or line) rather than allowed to overflow into the excluded ink region
  // right after it. `stuckLines` is purely a termination guarantee for the pathological case
  // of a single word wider than the widest segment on every line (a giant unbroken token) —
  // without it that word would never fit anywhere and the loop would never advance.
  function layoutTokens(tokens, width, lineHeight, spaceWidth, fontFamily, fontSize, shapes) {
    const placed = [];
    let y = 0;
    let ti = 0;
    let stuckLines = 0;
    let guard = 0;
    while (ti < tokens.length && guard++ < 20000) {
      const segments = availableSegments(y, y + lineHeight, width, shapes);
      let placedThisLine = false;
      for (const [segStart, segEnd] of segments) {
        let x = segStart;
        let first = true;
        while (ti < tokens.length) {
          const w = tokenWidth(tokens[ti], fontFamily, fontSize);
          const gap = first ? 0 : spaceWidth;
          const forceFit = stuckLines >= 3 && first;
          if (!forceFit && x + gap + w > segEnd) break;
          x += gap;
          placed.push({ token: tokens[ti], x, y, width: w });
          x += w;
          ti++;
          first = false;
          placedThisLine = true;
        }
        if (ti >= tokens.length) break;
      }
      stuckLines = placedThisLine ? 0 : stuckLines + 1;
      y += lineHeight;
    }
    return { placed, height: Math.max(y, lineHeight) };
  }

  function renderTokens(el, placed) {
    el.querySelectorAll(':scope > .dw-word').forEach((n) => n.remove());
    const frag = document.createDocumentFragment();
    for (const { token, x, y } of placed) {
      const span = document.createElement('span');
      span.className = 'dw-word';
      span.style.left = `${x}px`;
      span.style.top = `${y}px`;
      for (const seg of token) {
        if (seg.italic) {
          const em = document.createElement('em');
          em.textContent = seg.text;
          span.appendChild(em);
        } else {
          span.appendChild(document.createTextNode(seg.text));
        }
      }
      frag.appendChild(span);
    }
    el.appendChild(frag);
  }

  // First time we see a paragraph: capture its original content for layout (tokens) and for
  // accessibility/fallback (a visually-hidden copy — screen readers and text search still see
  // the real sentence; sighted users see the positioned word layout instead).
  function setupParagraph(el) {
    if (el.__dwTokens) return;
    el.__dwTokens = tokenize(el);
    const originalHTML = el.innerHTML;
    el.innerHTML = '';
    const srOnly = document.createElement('span');
    srOnly.className = 'dw-sr-only';
    srOnly.innerHTML = originalHTML;
    el.appendChild(srOnly);
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  }

  // ---------- doodle overlay ----------

  class DoodleOverlay {
    constructor(container, state) {
      this.container = container;
      this.state = state;
      this.strokes = [];
      this.active = null;
      this.nextId = 1;

      if (getComputedStyle(container).position === 'static') {
        container.style.position = 'relative';
      }

      this.canvas = document.createElement('canvas');
      this.canvas.className = 'doodle-wrap-canvas';
      container.insertBefore(this.canvas, container.firstChild);
      this.ctx = this.canvas.getContext('2d');

      this._resize = this._resize.bind(this);
      this._resize();
      window.addEventListener('resize', debounce(() => {
        this._resize();
        this._rebuildLayout();
      }, 150));

      this.canvas.addEventListener('pointerdown', (e) => this._onDown(e));
      this.canvas.addEventListener('pointermove', (e) => this._onMove(e));
      window.addEventListener('pointerup', (e) => this._onUp(e));
      window.addEventListener('pointercancel', (e) => this._onUp(e));

      this._restore();
    }

    _resize() {
      const rect = this.container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      this.width = rect.width;
      this.height = rect.height;
      this.canvas.width = Math.max(1, rect.width * dpr);
      this.canvas.height = Math.max(1, rect.height * dpr);
      this.canvas.style.width = `${rect.width}px`;
      this.canvas.style.height = `${rect.height}px`;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this._paintAll();
    }

    _localPoint(e) {
      const rect = this.canvas.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top, e.pressure || 0.5];
    }

    _onDown(e) {
      if (e.button !== undefined && e.button !== 0) return;
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        // Nice-to-have (keeps tracking if the cursor leaves the canvas mid-stroke), not
        // required for drawing.
      }
      const [x, y, p] = this._localPoint(e);

      if (this.state.tool === 'stamp') {
        this._placeStamp(x, y);
        return;
      }

      this.active = {
        pointerId: e.pointerId,
        id: this.nextId++,
        points: [[x, y, p]],
        color: this.state.color,
        size: this.state.size,
        tool: this.state.tool,
      };

      if (this.active.tool === 'eraser') this._eraseNear(x, y, this.active.size);
    }

    _onMove(e) {
      if (!this.active || e.pointerId !== this.active.pointerId) return;
      const [x, y, p] = this._localPoint(e);
      this.active.points.push([x, y, p]);

      if (this.active.tool === 'eraser') {
        this._eraseNear(x, y, this.active.size);
        this._paintAll();
      } else {
        this._paintAll(this.active);
      }
    }

    _onUp(e) {
      if (!this.active || e.pointerId !== this.active.pointerId) return;
      const stroke = this.active;
      this.active = null;

      if (stroke.tool === 'eraser') {
        this._paintAll();
        return;
      }
      if (stroke.points.length < 2) return;

      stroke.outline = outlineOf(stroke.points, stroke.size);
      this.strokes.push(stroke);
      this._paintAll();
      this._rebuildLayout();
      this._persist();
    }

    _eraseNear(x, y, radius) {
      const before = this.strokes.length;
      this.strokes = this.strokes.filter(
        (s) => !s.points.some(([px, py]) => Math.hypot(px - x, py - y) < radius + 8)
      );
      if (this.strokes.length !== before) {
        this._rebuildLayout();
        this._persist();
      }
    }

    // A hand-picked circle radius for the exclusion zone is a guess at how big the emoji
    // glyph renders — actual emoji fonts vary a lot in how much of their em-box they fill, and
    // guessing too small lets the visible glyph poke out past the invisible wrap shape and sit
    // on top of text. ctx.measureText's actualBoundingBox* gives the real rendered extent on
    // whatever font this browser/OS actually uses.
    _placeStamp(x, y) {
      const emoji = this.state.stamp || '⭐';
      const size = 36;
      const padding = 4;
      const ctx = this.ctx;
      ctx.save();
      ctx.font = `${size}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const m = ctx.measureText(emoji);
      ctx.restore();

      const hasMetrics = [m.actualBoundingBoxLeft, m.actualBoundingBoxRight, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent].every(Number.isFinite);
      const left = x - (hasMetrics ? m.actualBoundingBoxLeft : size * 0.55) - padding;
      const right = x + (hasMetrics ? m.actualBoundingBoxRight : size * 0.55) + padding;
      const top = y - (hasMetrics ? m.actualBoundingBoxAscent : size * 0.55) - padding;
      const bottom = y + (hasMetrics ? m.actualBoundingBoxDescent : size * 0.55) + padding;
      const points = [[left, top], [right, top], [right, bottom], [left, bottom]];
      const stroke = { id: this.nextId++, tool: 'stamp', emoji, center: [x, y], size, points, outline: points };
      this.strokes.push(stroke);
      this._paintAll();
      this._rebuildLayout();
      this._persist();
    }

    _paintAll(preview) {
      const ctx = this.ctx;
      ctx.clearRect(0, 0, this.width, this.height);
      for (const s of this.strokes) this._paintStroke(s);
      if (preview && preview.tool === 'pen') {
        ctx.fillStyle = preview.color;
        this._fillOutline(outlineOf(preview.points, preview.size));
      }
    }

    _paintStroke(s) {
      const ctx = this.ctx;
      if (s.tool === 'stamp') {
        ctx.save();
        ctx.font = `${s.size}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(s.emoji, s.center[0], s.center[1]);
        ctx.restore();
        return;
      }
      ctx.fillStyle = s.color;
      this._fillOutline(s.outline);
    }

    _fillOutline(outline) {
      if (!outline || outline.length < 3) return;
      const ctx = this.ctx;
      ctx.beginPath();
      ctx.moveTo(outline[0][0], outline[0][1]);
      for (let i = 1; i < outline.length; i++) ctx.lineTo(outline[i][0], outline[i][1]);
      ctx.closePath();
      ctx.fill();
    }

    // Re-lays-out every paragraph's text against the current set of strokes. Each paragraph
    // works in its own local coordinate space (translated from the shared canvas coordinate
    // space each stroke is recorded in), independently of every other paragraph, and every
    // shape is checked against every line directly — there's no float collision system in the
    // middle to shove anything off its intended spot, so this handles any number of
    // overlapping or tightly clustered strokes the same way it handles one.
    _rebuildLayout() {
      const canvasRect = this.canvas.getBoundingClientRect();
      const paragraphs = this.container.querySelectorAll(PARAGRAPH_SELECTOR);

      for (const el of paragraphs) {
        setupParagraph(el);
        const rect = el.getBoundingClientRect();
        const offX = canvasRect.left - rect.left;
        const offY = canvasRect.top - rect.top;

        // shapes translated into this paragraph's local coordinate space
        const localShapes = this.strokes.map((s) => ({
          outline: s.outline.map(([x, y]) => [x + offX, y + offY]),
        }));

        const width = rect.width;
        const cs = getComputedStyle(el);
        const fontFamily = cs.fontFamily;
        const fontSize = parseFloat(cs.fontSize) || 16;
        let lineHeight = parseFloat(cs.lineHeight);
        if (!Number.isFinite(lineHeight)) lineHeight = fontSize * 1.3;
        const spaceWidth = measureWidth(' ', fontFamily, fontSize, false) || fontSize * 0.3;

        const { placed, height } = layoutTokens(el.__dwTokens, width, lineHeight, spaceWidth, fontFamily, fontSize, localShapes);
        renderTokens(el, placed);
        el.style.height = `${height}px`;
      }
    }

    clear() {
      this.strokes = [];
      this._paintAll();
      this._rebuildLayout();
      this._persist();
    }

    _persist() {
      try {
        const data = this.strokes.map((s) => ({
          tool: s.tool,
          points: s.points,
          size: s.size,
          color: s.color,
          emoji: s.emoji,
          center: s.center,
        }));
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch {
        // storage full or unavailable (private browsing) — doodles just won't persist
      }
    }

    _restore() {
      let saved;
      try {
        saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      } catch {
        saved = [];
      }
      this._rebuildLayout(); // lay out the plain (no-doodle) text either way, before any restore
      if (!saved.length) return;
      for (const s of saved) {
        const stroke = { id: this.nextId++, ...s };
        stroke.outline = s.tool === 'stamp' ? s.points : outlineOf(s.points, s.size);
        this.strokes.push(stroke);
      }
      this._paintAll();
      this._rebuildLayout();
    }
  }

  function createToolbar(container, state, { onClear }) {
    const sep = () => {
      const el = document.createElement('div');
      el.className = 'dw-sep';
      return el;
    };
    const COLORS = ['#e63946', '#f4a300', '#588157', '#1d4ed8', '#6a4c93', '#111111'];
    const STAMPS = ['🌸', '⭐'];
    const toolButtons = [];
    const swatchButtons = [];

    const setActiveTool = (btn) => toolButtons.forEach((b) => b.classList.toggle('active', b === btn));
    const setActiveSwatch = (btn) => swatchButtons.forEach((b) => b.classList.toggle('active', b === btn));

    const colorGroup = document.createElement('div');
    colorGroup.className = 'dw-group';
    COLORS.forEach((color, i) => {
      const btn = document.createElement('button');
      btn.className = 'dw-swatch';
      btn.style.background = color;
      btn.title = color;
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.color = color;
        state.tool = 'pen';
        setActiveSwatch(btn);
        setActiveTool(penBtn);
      });
      swatchButtons.push(btn);
      colorGroup.appendChild(btn);
      if (i === 0) setActiveSwatch(btn);
    });

    const customWrap = document.createElement('label');
    customWrap.className = 'dw-swatch custom';
    customWrap.title = '自定义颜色';
    const customInput = document.createElement('input');
    customInput.type = 'color';
    customInput.value = state.color;
    customInput.addEventListener('input', () => {
      state.color = customInput.value;
      state.tool = 'pen';
      setActiveSwatch(null);
      setActiveTool(penBtn);
    });
    customWrap.appendChild(customInput);
    colorGroup.appendChild(customWrap);
    container.appendChild(colorGroup);
    container.appendChild(sep());

    const toolGroup = document.createElement('div');
    toolGroup.className = 'dw-group';
    const penBtn = document.createElement('button');
    penBtn.className = 'dw-btn';
    penBtn.type = 'button';
    penBtn.textContent = '✏️';
    penBtn.title = '画笔';
    penBtn.addEventListener('click', () => {
      state.tool = 'pen';
      setActiveTool(penBtn);
    });
    toolButtons.push(penBtn);
    toolGroup.appendChild(penBtn);

    const eraserBtn = document.createElement('button');
    eraserBtn.className = 'dw-btn';
    eraserBtn.type = 'button';
    eraserBtn.textContent = '🧽';
    eraserBtn.title = '橡皮';
    eraserBtn.addEventListener('click', () => {
      state.tool = 'eraser';
      setActiveTool(eraserBtn);
    });
    toolButtons.push(eraserBtn);
    toolGroup.appendChild(eraserBtn);
    container.appendChild(toolGroup);
    container.appendChild(sep());
    setActiveTool(penBtn);

    const sizeGroup = document.createElement('div');
    sizeGroup.className = 'dw-group';
    const sizeInput = document.createElement('input');
    sizeInput.type = 'range';
    sizeInput.className = 'dw-size';
    sizeInput.min = '2';
    sizeInput.max = '30';
    sizeInput.value = String(state.size);
    sizeInput.addEventListener('input', () => {
      state.size = Number(sizeInput.value);
    });
    sizeGroup.appendChild(sizeInput);
    container.appendChild(sizeGroup);
    container.appendChild(sep());

    const stampGroup = document.createElement('div');
    stampGroup.className = 'dw-group';
    STAMPS.forEach((emoji) => {
      const btn = document.createElement('button');
      btn.className = 'dw-btn';
      btn.type = 'button';
      btn.textContent = emoji;
      btn.title = `盖章：${emoji}`;
      btn.addEventListener('click', () => {
        state.tool = 'stamp';
        state.stamp = emoji;
        setActiveTool(btn);
      });
      toolButtons.push(btn);
      stampGroup.appendChild(btn);
    });
    container.appendChild(stampGroup);
    container.appendChild(sep());

    const clearBtn = document.createElement('button');
    clearBtn.className = 'dw-clear';
    clearBtn.type = 'button';
    clearBtn.textContent = 'Clear doodles';
    clearBtn.addEventListener('click', () => onClear());
    container.appendChild(clearBtn);
  }

  const state = { tool: 'pen', color: '#e63946', size: 8, stamp: '🌸' };

  const toolbar = document.createElement('div');
  toolbar.className = 'doodle-wrap-toolbar';
  document.body.appendChild(toolbar);

  const overlay = new DoodleOverlay(content, state);
  createToolbar(toolbar, state, { onClear: () => overlay.clear() });

  // Global (not per-page) show/hide toggle, remembered across page navigation — the toolbar
  // is useful on a content page but shouldn't have to be dismissed by hand on every one.
  const toggleBtn = document.createElement('button');
  toggleBtn.className = 'dw-toggle';
  toggleBtn.type = 'button';
  toggleBtn.title = '显示/隐藏涂鸦工具';
  toggleBtn.textContent = '🖊️';
  document.body.appendChild(toggleBtn);

  const applyVisibility = (visible) => {
    toolbar.style.display = visible ? 'flex' : 'none';
    toggleBtn.title = visible ? '隐藏涂鸦工具' : '显示涂鸦工具';
  };
  let visible = localStorage.getItem(TOOLBAR_VISIBLE_KEY) !== 'false';
  applyVisibility(visible);
  toggleBtn.addEventListener('click', () => {
    visible = !visible;
    localStorage.setItem(TOOLBAR_VISIBLE_KEY, String(visible));
    applyVisibility(visible);
  });
})();
