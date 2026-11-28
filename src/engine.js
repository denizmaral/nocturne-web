// Nocturne Web engine: darkens a page without touching the page's own styles.
//
// For every stylesheet on the page it builds a dark copy of each colour declaration and
// puts the copies in one extra stylesheet. Copies keep the original selectors (prefixed with
// a gate on <html>), !important and order, so they win over the originals exactly where the
// originals won before. Removing the gate attribute restores the page instantly.
//
// Colours: light backgrounds -> dark, dark text -> light, hue and chroma kept (see color.js).
"use strict";

(function (root) {
  const { Color, parseColor, NAMED, KEYWORDS } = root.NocturneColor;

  const GATE_ATTR = "data-nocturne-web";
  const GATE = `html[${GATE_ATTR}]`;
  const ID_ATTR = "data-nw-id";
  const FIX_ATTR = "data-nw-fix";
  const STYLE_ID = "nocturne-web";
  const DYNAMIC_ID = "nocturne-web-elements";
  const PLACEHOLDER_ID = "nocturne-web-placeholder";
  const OWN_IDS = new Set([STYLE_ID, DYNAMIC_ID, PLACEHOLDER_ID]);
  const BLEND_ATTR = "data-nw-blend";
  // Blend modes that only work on a light backdrop: shops draw product photos on white with
  // mix-blend-mode: multiply in a grey box, so the white takes the grey. On a dark backdrop each
  // of these takes the photo to nearly black (CSS Compositing 1: multiply cb * cs, darken
  // min(cb, cs), color-burn 1 - min(1, (1 - cb) / cs) are all small for a small cb).
  const DARKENING = /^\s*(?:multiply|darken|color-burn)\s*$/i;
  // Of those, the modes for which a white backdrop leaves the photo unchanged, B(1, cs) = cs:
  // multiply (1 * cs) and darken (min(1, cs)). Not color-burn: B(1, cs) = 1, the photo would vanish.
  const WHITE_KEEPS_PHOTO = /^\s*(?:multiply|darken)\s*$/i;
  const BLEND_NEUTRAL = "#fff";
  // Elements whose style attribute sets a blend mode (rules are found while copying stylesheets).
  const INLINE_BLEND = '[style*="mix-blend-mode"]';
  // What a blend pass looks at, from least to most: what was added (and photos that loaded), the
  // whole document after a rebuild (new rules), or that and every override and waiting element
  // (the poll).
  const SCAN = { added: 0, document: 1, full: 2 };
  // The common "visually hidden" pattern draws a screen-reader label 1px by 1px.
  const VISUALLY_HIDDEN_PX = 1;
  // A background more opaque than this hides what is behind it.
  const OPAQUE_ALPHA = 0.5;
  const WAIT = Symbol("wait");
  // Declarations that paint an element's background (what a blended photo sits on).
  const BACKGROUND = /^background(?:-color|-image)?$/;

  // Longhands we darken, and the role of their colours.
  const ROLE = {
    "color": "text", "-webkit-text-fill-color": "text", "text-decoration-color": "text", "caret-color": "text",
    "text-emphasis-color": "text", "fill": "text", "stroke": "text",
    "background-color": "bg", "background-image": "bg", "box-shadow": "bg", "outline-color": "bg", "column-rule-color": "bg",
    "border-top-color": "bg", "border-right-color": "bg", "border-bottom-color": "bg", "border-left-color": "bg",
    "border-block-start-color": "bg", "border-block-end-color": "bg", "border-inline-start-color": "bg", "border-inline-end-color": "bg",
  };
  // When a shorthand contains var(), the CSSOM only exposes the shorthand's text.
  const SHORTHANDS = [
    ["background", "bg"], ["border", "bg"], ["border-color", "bg"], ["border-top", "bg"], ["border-right", "bg"],
    ["border-bottom", "bg"], ["border-left", "bg"], ["border-block", "bg"], ["border-inline", "bg"],
    ["border-block-start", "bg"], ["border-block-end", "bg"], ["border-inline-start", "bg"], ["border-inline-end", "bg"],
    ["outline", "bg"], ["column-rule", "bg"], ["text-decoration", "text"],
  ];
  const PREFIX = { bg: "--nw-bg-", text: "--nw-fg-" };

  const BASE = `${GATE}{color-scheme:dark;color:#ebebeb;background-color:#1a1a1a}`
    + `:where(${GATE}) :where(a:link){color:#8ab4f8}:where(${GATE}) :where(a:visited){color:#c58af9}`;

  // ---------------------------------------------------------------------------------------
  // Values

  const cache = new Map();

  /** A colour's dark version; notes in `report` (if given) when it differs from the colour. */
  function adjust(c, role, report) {
    const d = c.adjusted(role);
    if (report && d !== c) report.changed = true;
    return d;
  }

  /**
   * Dark version of a colour value for a role: { out, changed }. out is null to drop the copy;
   * changed is true if a colour in it was darkened (or may be: a var() points at a dark twin).
   */
  function convertEntry(value, role) {
    const key = role + "|" + value;
    const hit = cache.get(key);
    if (hit) return hit;
    const report = { changed: false };
    let out;
    const v = value.trim();
    const lower = v.toLowerCase();
    if (KEYWORDS.has(lower) || lower.startsWith("light-dark(")) {
      out = v;  // light-dark() follows the dark colour-scheme by itself
    } else {
      const c = lower.includes("var(") ? null : parseColor(v);
      out = c ? adjust(c, role, report).css() : rewriteTokens(v, role, report);
    }
    if (cache.size > 20000) cache.clear();
    const entry = { out, changed: report.changed };
    cache.set(key, entry);
    return entry;
  }

  /** Dark version of a colour value for a role, or null to drop the copy. */
  function convertValue(value, role) {
    return convertEntry(value, role).out;
  }

  /** Index just past the ")" matching the "(" at `open`. */
  function closingParen(s, open) {
    let depth = 0, quote = null;
    for (let i = open; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === quote && s[i - 1] !== "\\") quote = null; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) return i + 1;
    }
    return s.length;
  }

  function splitTopLevel(s, sep) {
    const parts = [];
    let depth = 0, quote = null, start = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === sep && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
    }
    parts.push(s.slice(start));
    return parts;
  }

  const COLOR_FN = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i;
  const TOKEN = /url\(|var\(|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix|color|light-dark)\(|#[0-9a-f]+\b|[a-z_-][a-z0-9_-]*|"[^"]*"|'[^']*'/iy;

  /**
   * Rewrites every colour inside a value such as a gradient, a shadow or a border shorthand,
   * and points var() references at their dark twins. Returns null if it meets a colour
   * function it can't convert.
   */
  function rewriteTokens(value, role, report) {
    let out = "", i = 0;
    while (i < value.length) {
      TOKEN.lastIndex = i;
      const m = TOKEN.exec(value);
      if (!m) { out += value[i++]; continue; }
      const tok = m[0], lower = tok.toLowerCase();
      if (lower === "url(" || lower === "light-dark(") {
        const end = closingParen(value, i + tok.length - 1);
        out += value.slice(i, end); i = end; continue;
      }
      if (lower === "var(") {
        const end = closingParen(value, i + 3);
        const inner = value.slice(i + 4, end - 1);
        const [name, ...rest] = splitTopLevel(inner, ",");
        const fallback = rest.length ? rest.join(",") : null;
        const n = name.trim();
        let fb = "";
        if (fallback !== null) {
          const conv = rewriteTokens(fallback, role, report);
          fb = "," + (conv === null ? fallback : conv);
        }
        if (n.startsWith("--") && report) report.changed = true;  // its dark twin is used
        out += n.startsWith("--") ? `var(${PREFIX[role]}${n.slice(2)},var(${n}${fb}))` : value.slice(i, end);
        i = end; continue;
      }
      if (tok.endsWith("(")) {  // a colour function
        const end = closingParen(value, i + tok.length - 1);
        const whole = value.slice(i, end);
        if (/var\(/i.test(whole)) {
          const inner = rewriteTokens(whole.slice(tok.length, -1), role, report);
          if (inner === null) return null;
          out += tok + inner + ")";
        } else {
          const c = parseColor(whole);
          if (!c) return null;
          out += adjust(c, role, report).css();
        }
        i = end; continue;
      }
      if (tok[0] === "#") {
        const c = parseColor(tok);
        out += c ? adjust(c, role, report).css() : tok;  // a malformed hex is invalid CSS anyway
        i += tok.length; continue;
      }
      if (Object.prototype.hasOwnProperty.call(NAMED, lower) && value[i + tok.length] !== "(") {
        out += adjust(parseColor(tok), role, report).css();
        i += tok.length; continue;
      }
      out += tok; i += tok.length;
    }
    return out;
  }

  const RGB_CHANNELS = /^(\d{1,3}(?:\.\d+)?)(\s*,\s*|\s+)(\d{1,3}(?:\.\d+)?)\2(\d{1,3}(?:\.\d+)?)$/;
  const HSL_CHANNELS = /^(-?\d+(?:\.\d+)?)(deg)?(\s*,\s*|\s+)(\d+(?:\.\d+)?)%\3(\d+(?:\.\d+)?)%$/;
  const COLORISH = /var\(|#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i;
  const round1 = (v) => Math.round(v * 10) / 10;

  /**
   * Dark twins of a custom property, e.g. `--bg: #fff` -> `--nw-bg-bg: #1a1a1a` and
   * `--nw-fg-bg: #fff`. Handles plain colours, colour channel lists used as
   * `rgb(var(--x))` / `hsl(var(--x))`, var() chains and values containing colours.
   */
  function convertCustomProperty(value) {
    const v = value.trim();
    if (!v) return null;
    const rgb = RGB_CHANNELS.exec(v);
    if (rgb && [rgb[1], rgb[3], rgb[4]].every((x) => +x <= 255)) {
      const c = new Color(+rgb[1] / 255, +rgb[3] / 255, +rgb[4] / 255);
      const fmt = (d) => d.bytes.join(rgb[2]);
      return { bg: fmt(c.adjusted("bg")), text: fmt(c.adjusted("text")) };
    }
    const hsl = HSL_CHANNELS.exec(v);
    if (hsl) {
      const c = Color.fromHSL(((+hsl[1] % 360) + 360) % 360 / 360, +hsl[4] / 100, +hsl[5] / 100);
      const fmt = (d) => { const x = d.hsl; return `${round1(x.h * 360)}${hsl[2] || ""}${hsl[3]}${round1(x.s * 100)}%${hsl[3]}${round1(x.l * 100)}%`; };
      return { bg: fmt(c.adjusted("bg")), text: fmt(c.adjusted("text")) };
    }
    const words = v.toLowerCase().match(/[a-z]+/g) || [];
    if (!COLORISH.test(v) && !words.some((w) => Object.prototype.hasOwnProperty.call(NAMED, w))) return null;
    const bg = convertValue(v, "bg"), text = convertValue(v, "text");
    return bg === null || text === null ? null : { bg, text };
  }

  // ---------------------------------------------------------------------------------------
  // Rules

  const ROOT_SELECTOR = /^(html|:root)(?![\w-])/i;

  /**
   * `.a, body .b, html.x` -> `html[gate] .a, html[gate].a, html[gate] body .b, html[gate].x`.
   * A selector that starts with a class, attribute, id or pseudo-class may also match <html>
   * itself (GitHub defines its colour variables on `[data-color-mode="light"]`), so it gets a
   * second form that applies to the root. Both forms add the same specificity.
   */
  function scoped(selectorText) {
    const out = [];
    for (const raw of splitTopLevel(selectorText, ",")) {
      const s = raw.trim();
      if (!s) continue;
      const m = ROOT_SELECTOR.exec(s);
      if (m) { out.push(GATE + s.slice(m[0].length)); continue; }
      out.push(`${GATE} ${s}`);
      if (/^[.#[:*]/.test(s) && !s.startsWith("::")) out.push(GATE + (s[0] === "*" ? s.slice(1) : s));
    }
    return out.join(",");
  }

  /**
   * The dark declarations for one CSSStyleDeclaration (a rule's or an element's):
   * { decls, darkensBackground } (true if a background colour in it was darkened).
   */
  function darkDeclarations(style, stats, forceImportant) {
    const decls = [];
    let darkensBackground = false;
    const imp = (p) => (forceImportant || style.getPropertyPriority(p) ? " !important" : "");
    const image = style.getPropertyValue("background-image");
    // Where a background image is involved we can't know how light it is: keep the colours
    // (but still copy them, so the copy relates to other copies exactly as before).
    const keep = /url\(/i.test(image);
    let pending = false;
    for (let i = 0; i < style.length; i++) {
      const prop = style[i];
      if (prop.startsWith("--")) {
        const twins = convertCustomProperty(style.getPropertyValue(prop));
        if (twins) {
          decls.push(`${PREFIX.bg}${prop.slice(2)}:${twins.bg}${imp(prop)}`, `${PREFIX.text}${prop.slice(2)}:${twins.text}${imp(prop)}`);
          stats.variables++;
        }
        continue;
      }
      if (prop === "color-scheme") {
        // An element that forces a light scheme would keep light-dark() colours and system
        // colours (Canvas, CanvasText...) light: give it the dark scheme too.
        const v = style.getPropertyValue(prop);
        if (/\blight\b/i.test(v) && !/\bdark\b/i.test(v)) decls.push(`color-scheme:dark${imp(prop)}`);
        continue;
      }
      const role = ROLE[prop];
      if (!role) continue;
      const value = style.getPropertyValue(prop);
      if (value === "") { pending = true; continue; }  // part of a shorthand with var()
      if (prop === "background-image" && !/gradient\(/i.test(value)) continue;
      const entry = keep ? { out: value, changed: false } : convertEntry(value, role);
      const dark = entry.out;
      if (dark === null) { stats.dropped++; continue; }
      if (entry.changed && BACKGROUND.test(prop)) darkensBackground = true;
      decls.push(`${prop}:${dark}${imp(prop)}`);
    }
    if (pending) {
      for (const [shorthand, role] of SHORTHANDS) {
        const value = style.getPropertyValue(shorthand);
        if (!value || !/var\(/i.test(value)) continue;
        const report = { changed: false };
        const dark = keep ? value : rewriteTokens(value, role, report);
        if (dark === null) { stats.dropped++; continue; }
        if (report.changed && BACKGROUND.test(shorthand)) darkensBackground = true;
        decls.push(`${shorthand}:${dark}${imp(shorthand)}`);
      }
    }
    return { decls, darkensBackground };
  }

  /**
   * What copying stylesheets learns besides CSS, for checkBlends: selectors of top-level rules
   * that draw with a darkening blend mode, and of those whose background we darken.
   */
  const newFindings = () => ({ blend: [], darkBg: [] });
  function addFindings(into, from) {
    for (const key in into) into[key].push(...from[key]);
  }
  function sliceFindings(findings, start) {
    const out = {};
    for (const key in findings) out[key] = findings[key].slice(start[key]);
    return out;
  }
  const findingsLength = (findings) => Object.fromEntries(Object.entries(findings).map(([k, v]) => [k, v.length]));

  // Converted copies of top-level rules, per rule object (separately for the document and for
  // shadow roots, whose selectors are written differently). CSS-in-JS libraries add rules one
  // at a time; this keeps re-copying their sheet cheap.
  const ruleCache = { document: new WeakMap(), shadow: new WeakMap() };

  function copyRules(rules, nested, out) {
    let css = "";
    const cache = out.mirrorBody ? ruleCache.document : ruleCache.shadow;
    for (const rule of rules) {
      if (!nested && "selectorText" in rule) {
        const hit = cache.get(rule);
        if (hit) {
          css += hit.css; out.root += hit.root; addFindings(out.findings, hit.findings);
          out.stats.rules += hit.rules; out.stats.variables += hit.variables; out.stats.dropped += hit.dropped;
          continue;
        }
        const before = { css: css.length, root: out.root.length, findings: findingsLength(out.findings), ...out.stats };
        css += copyRules([rule], true, { ...out, topLevel: true, stats: out.stats, set root(v) { out.root = v; }, get root() { return out.root; } });
        cache.set(rule, {
          css: css.slice(before.css), root: out.root.slice(before.root), findings: sliceFindings(out.findings, before.findings),
          rules: out.stats.rules - before.rules, variables: out.stats.variables - before.variables, dropped: out.stats.dropped - before.dropped,
        });
        continue;
      }
      if (nested && !("selectorText" in rule) && rule.style && !("cssRules" in rule)) {
        // Declarations directly inside a nested @media (CSSNestedDeclarations).
        const { decls } = darkDeclarations(rule.style, out.stats, false);
        if (decls.length) css += decls.join(";") + ";";
      } else if ("selectorText" in rule && rule.style) {
        const { decls, darkensBackground } = darkDeclarations(rule.style, out.stats, false);
        // A nested rule's selector is relative to its parent's: only top-level ones are findings.
        if (!nested || out.topLevel) {
          if (DARKENING.test(rule.style.getPropertyValue("mix-blend-mode"))) out.findings.blend.push(rule.selectorText);
          if (darkensBackground) out.findings.darkBg.push(rule.selectorText);
        }
        const inner = rule.cssRules && rule.cssRules.length ? copyRules(rule.cssRules, true, { ...out, topLevel: false, stats: out.stats, set root(v) { out.root = v; }, get root() { return out.root; } }) : "";
        if (!decls.length && !inner) continue;
        out.stats.rules++;
        const top = !nested || out.topLevel;
        css += `${top ? out.scope(rule.selectorText) : rule.selectorText}{${decls.join(";")}${decls.length ? ";" : ""}${inner}}`;
        // A body background normally fills the window; our root default would stop that.
        if (top && out.mirrorBody && rule.selectorText.trim().toLowerCase() === "body") {
          const bg = decls.find((d) => d.startsWith("background-color:"));
          if (bg) out.root += `${GATE}{${bg.replace(" !important", "")}}`;
        }
      } else if ("styleSheet" in rule && "href" in rule) {
        out.imports.push(rule);
      } else if ("cssRules" in rule && !("appendRule" in rule)) {  // grouping rules, not @keyframes
        const inner = copyRules(rule.cssRules, nested, out);
        if (!inner) continue;
        let prelude;
        if ("media" in rule && rule.media) prelude = `@media ${rule.media.mediaText}`;
        else if ("containerQuery" in rule) prelude = `@container ${rule.containerName || ""} ${rule.containerQuery}`;
        else if ("conditionText" in rule) prelude = `@supports ${rule.conditionText}`;
        else if ("name" in rule && typeof rule.name === "string") prelude = `@layer ${rule.name}`;
        else prelude = rule.cssText.slice(0, rule.cssText.indexOf("{")).trim();
        css += `${prelude}{${inner}}`;
      }
    }
    return css;
  }

  // ---------------------------------------------------------------------------------------
  // Contrast helpers

  function contrast(a, b) {
    const x = a.luminance, y = b.luminance;
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  function blend(fg, bg) {
    if (fg.a >= 1) return fg;
    return new Color(fg.r * fg.a + bg.r * (1 - fg.a), fg.g * fg.a + bg.g * (1 - fg.a), fg.b * fg.a + bg.b * (1 - fg.a));
  }

  function composedParent(e) {
    if (e.assignedSlot) return e.assignedSlot;
    if (e.parentElement) return e.parentElement;
    const root = e.getRootNode();
    return root && root.host ? root.host : null;
  }

  /**
   * The nearest element at or above `el` that paints a background: { box, color } (gradient:
   * true for a gradient, by its first colour), or { box, image: true } if a picture is in the
   * way, or {} if nothing paints one.
   */
  function backdrop(el, win) {
    for (let e = el; e && e.nodeType === 1; e = composedParent(e)) {
      const cs = win.getComputedStyle(e);
      if (cs.backgroundImage && cs.backgroundImage !== "none") {
        if (!/gradient\(/i.test(cs.backgroundImage)) return { box: e, image: true };
        const m = /rgba?\([^)]*\)/i.exec(cs.backgroundImage);
        if (m) return { box: e, color: parseColor(m[0]), gradient: true };
      }
      const c = parseColor(cs.backgroundColor);
      if (c && c.a > OPAQUE_ALPHA) return { box: e, color: c };
    }
    return {};
  }

  /** The colour behind an element, or null if a background image is in the way. */
  function backgroundBehind(el, win) {
    const { color, image } = backdrop(el, win);
    if (image) return null;
    if (color) return color;
    const scheme = win.getComputedStyle(el.ownerDocument.documentElement).colorScheme || "";
    return scheme.includes("dark") ? new Color(0.11, 0.11, 0.11) : new Color(1, 1, 1);
  }

  // ---------------------------------------------------------------------------------------
  // Engine

  let nextId = 1;

  /**
   * Darkens one styling scope: the document, or the shadow root of a web component (whose
   * styles the document's stylesheets can't reach). The document's engine finds shadow roots
   * and runs a child engine for each. Inside a shadow root there is no <html> to gate on, so
   * the dark copies go into an adopted stylesheet that is added last and removed when off.
   */
  class Engine {
    constructor(root, fetchCSS, { shadow = false } = {}) {
      this.root = root;
      this.shadow = shadow;
      this.doc = shadow ? root.ownerDocument : root;
      this.win = this.doc.defaultView;
      this.fetchCSS = fetchCSS;
      this.children = new Map();         // shadow root -> Engine
      this.waitingFor = new Set();       // custom element names we wait to be defined
      this.ownSheets = {};               // shadow scopes: our adopted stylesheets
      this.ownCss = {};
      this.sheetCache = new WeakMap();   // sheet -> { count, out }
      this.fetchedCache = new Map();     // href -> out
      this.elements = new Map();         // id -> { ref, css }
      this.elementIds = new WeakMap();
      this.fixes = new Map();
      this.blendSelectors = [];          // valid selectors of top-level rules with a darkening blend mode
      this.blendQuery = INLINE_BLEND;    // those and inline blends, as one selector list
      this.darkBgSelectors = "";         // :is() of top-level rules whose background we darken
      this.inlineDarkBg = new WeakSet(); // elements whose inline background we darken
      this.blendChecked = new WeakSet(); // elements given an override (or framed by one)
      this.blendWaiting = new Set();     // not blended now, not laid out, or not on a backdrop of ours
      this.blendAdded = [];              // subtrees added since the last pass
      this.blendScan = SCAN.document;    // what the next pass looks at (SCAN)
      // Override target -> { kind, mode, images: Set of WeakRefs to the photos that depend on it }.
      // Re-decided on full passes. Keys are strong: a box that left stays until the next full
      // pass (the 5 s poll) drops it.
      this.blends = new Map();
      this.svgColours = new WeakMap();
      this.stats = { rules: 0, variables: 0, dropped: 0 };
      this.active = false;
      this.status = { state: "idle" };
    }

    newOut() {
      return {
        root: "", imports: [], findings: newFindings(), stats: { rules: 0, variables: 0, dropped: 0 },
        scope: this.shadow ? (s) => s : scoped, mirrorBody: !this.shadow,
      };
    }

    /** True if the page already has a dark background where people look. */
    looksDark() {
      const { win, doc } = this;
      const w = win.innerWidth, h = win.innerHeight;
      let dark = 0, total = 0;
      for (const fx of [0.1, 0.3, 0.5, 0.7, 0.9]) {
        for (const fy of [0.1, 0.3, 0.5, 0.7, 0.9]) {
          const el = doc.elementFromPoint(w * fx, h * fy);
          if (!el) continue;
          const bg = backgroundBehind(el, win);
          if (!bg) continue;
          total++;
          if (bg.luminance < 0.2) dark++;
        }
      }
      return total > 0 && dark / total >= 0.6;
    }

    async copySheet(sheet) {
      let rules = null;
      try {
        rules = sheet.cssRules;
      } catch (e) {
        if (e.name !== "SecurityError" || !sheet.href) return null;  // not loaded yet
        return this.copyFetched(sheet.href);
      }
      const cached = this.sheetCache.get(sheet);
      if (cached && cached.count === rules.length) return cached.out;
      const out = this.newOut();
      out.css = copyRules(rules, false, out);
      for (const imp of out.imports) {
        const inner = imp.styleSheet ? await this.copySheet(imp.styleSheet) : null;
        if (inner) {
          out.root += inner.root;
          addFindings(out.findings, inner.findings);
          const media = imp.media && imp.media.mediaText;
          out.css = (media ? `@media ${media}{${inner.css}}` : inner.css) + out.css;
          for (const k in out.stats) out.stats[k] += inner.stats[k];
        }
      }
      out.imports = [];
      this.sheetCache.set(sheet, { count: rules.length, out });
      return out;
    }

    /** A stylesheet from another site: fetched by the background script and parsed here. */
    async copyFetched(href, depth = 0) {
      if (this.fetchedCache.has(href)) return this.fetchedCache.get(href);
      this.status.fetched = (this.status.fetched || 0) + 1;
      const text = await this.fetchCSS(href);
      if (text == null) { this.status.unreadable = (this.status.unreadable || 0) + 1; this.fetchedCache.set(href, null); return null; }
      const out = this.newOut();
      out.css = "";
      if (depth < 4) {
        for (const m of text.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?([^;]*);/gi)) {
          let url;
          try { url = new URL(m[1], href).href; } catch (e) { continue; }
          const inner = await this.copyFetched(url, depth + 1);
          if (!inner) continue;
          const media = m[2].trim();
          out.css += media ? `@media ${media}{${inner.css}}` : inner.css;
          out.root += inner.root;
          addFindings(out.findings, inner.findings);
        }
      }
      const parser = this.doc.implementation.createHTMLDocument("");
      const style = parser.createElement("style");
      style.textContent = text.replace(/@import[^;]*;/gi, "");
      parser.head.appendChild(style);
      if (style.sheet) out.css += copyRules(style.sheet.cssRules, false, out);
      out.imports = [];
      this.fetchedCache.set(href, out);
      return out;
    }

    sheets() {
      const list = [];
      for (const s of this.root.styleSheets) {
        if (s.ownerNode && OWN_IDS.has(s.ownerNode.id)) continue;  // ours, including the placeholder
        list.push(s);
      }
      const mine = Object.values(this.ownSheets);
      try { for (const s of this.root.adoptedStyleSheets || []) if (!mine.includes(s)) list.push(s); } catch (e) { /* not supported */ }
      return list;
    }

    // Inline styles and colour attributes ------------------------------------------------

    /** True for SVG elements inside a multi-colour graphic (logo, illustration): leave those. */
    inIllustration(el) {
      const svg = el.closest("svg");
      if (!svg) return false;
      if (this.svgColours.has(svg)) return this.svgColours.get(svg);
      const colours = new Set();
      for (const e of svg.querySelectorAll("[fill],[stroke]")) {
        for (const name of ["fill", "stroke"]) {
          const c = e.getAttribute(name) && parseColor(e.getAttribute(name));
          if (c) colours.add(c.css());
        }
      }
      const result = colours.size > 2;
      this.svgColours.set(svg, result);
      return result;
    }

    /** An element's dark declarations from its inline style and colour attributes: { decls, darkensBackground }. */
    elementRule(el) {
      const decls = [];
      let darkensBackground = false;
      if (el.hasAttribute("style") && el.style && el.style.length) {
        const inline = darkDeclarations(el.style, this.stats, true);
        decls.push(...inline.decls);
        darkensBackground = inline.darkensBackground;
      }
      const tag = el.localName;
      const attr = (name, prop, role) => {
        const v = el.getAttribute(name);
        if (!v) return;
        const c = parseColor(v) || (/^[0-9a-f]{6}$/i.test(v) ? parseColor("#" + v) : null);
        if (!c) return;
        const dark = c.adjusted(role);
        if (BACKGROUND.test(prop) && dark !== c) darkensBackground = true;
        decls.push(`${prop}:${dark.css()}`);
      };
      if (el.hasAttribute("bgcolor")) attr("bgcolor", "background-color", "bg");
      if (tag === "font") attr("color", "color", "text");
      if (tag === "body") attr("text", "color", "text");
      if (el.namespaceURI === "http://www.w3.org/2000/svg" && !this.inIllustration(el)) {
        attr("fill", "fill", "text");
        attr("stroke", "stroke", "text");
      }
      return { decls, darkensBackground };
    }

    /** Updates one element's override. Returns true if the dark styles changed. */
    updateElement(el) {
      const { decls, darkensBackground } = this.elementRule(el);
      if (darkensBackground) this.inlineDarkBg.add(el); else this.inlineDarkBg.delete(el);
      let id = this.elementIds.get(el);
      if (!decls.length) {
        if (!id) return false;
        this.elements.delete(id);
        el.removeAttribute(ID_ATTR);
        this.elementIds.delete(el);
        return true;
      }
      if (!id) {
        id = nextId++;
        this.elementIds.set(el, id);
        el.setAttribute(ID_ATTR, String(id));
      }
      const css = this.shadow ? `:where([${ID_ATTR}="${id}"]){${decls.join(";")}}` : `:where(${GATE} [${ID_ATTR}="${id}"]){${decls.join(";")}}`;
      const old = this.elements.get(id);
      if (old && old.css === css) return false;
      this.elements.set(id, { ref: new WeakRef(el), css });
      return true;
    }

    scanElements(rootNode) {
      const sel = "[style],[bgcolor],font[color],body[text],svg [fill],svg [stroke]";
      let changed = false;
      if (rootNode.nodeType === 1 && rootNode.matches(sel)) changed = this.updateElement(rootNode) || changed;
      if (rootNode.querySelectorAll) for (const el of rootNode.querySelectorAll(sel)) changed = this.updateElement(el) || changed;
      return changed;
    }

    // Building and applying --------------------------------------------------------------

    /** The dark copies of all stylesheets (changes rarely). */
    async buildSheets() {
      const started = performance.now();
      this.stats = { rules: 0, variables: 0, dropped: 0 };
      let root = "", css = "", sheets = 0;
      const findings = newFindings();
      const list = this.sheets().filter((sheet) => !sheet.disabled);
      const outs = await Promise.all(list.map((sheet) => this.copySheet(sheet)));
      for (let i = 0; i < list.length; i++) {
        const sheet = list[i], out = outs[i];
        if (!out) continue;
        sheets++;
        root += out.root;
        addFindings(findings, out.findings);
        const media = sheet.media && sheet.media.mediaText;
        css += media && media !== "all" ? `@media ${media}{${out.css}}` : out.css;
        for (const k in out.stats) this.stats[k] += out.stats[k];
      }
      this.setBlendSelectors(new Set(findings.blend), new Set(findings.darkBg));
      this.status.sheets = sheets;
      Object.assign(this.status, this.stats);
      this.status.buildMs = Math.round(performance.now() - started);
      return `@media screen{${this.shadow ? "" : BASE}${root}${css}}`;
    }

    /** Overrides for inline styles and colour attributes, and readability fixes (changes often). */
    buildDynamic() {
      const parts = [];
      for (const [id, entry] of this.elements) {
        const el = entry.ref.deref();
        if (!el || !el.isConnected) { this.elements.delete(id); continue; }
        parts.push(entry.css);
      }
      this.status.inline = parts.length;
      if (this.blends.size) parts.push(this.blendRules());
      return `@media screen{${parts.join("")}${[...this.fixes.values()].join("")}}`;
    }

    setStyle(id, css) {
      if (this.shadow) {
        let sheet = this.ownSheets[id];
        if (!sheet) sheet = this.ownSheets[id] = new this.win.CSSStyleSheet();
        if (this.ownCss[id] !== css) { sheet.replaceSync(css); this.ownCss[id] = css; }
        this.adoptOwnSheets();
        return;
      }
      let el = this.doc.getElementById(id);
      if (!el) {
        el = this.doc.createElement("style");
        el.id = id;
      }
      if (!el.isConnected) this.doc.documentElement.appendChild(el);
      if (el.textContent !== css) el.textContent = css;
    }

    /** Keeps our sheets last in the shadow root's adopted stylesheets (components may reset them). */
    adoptOwnSheets() {
      const mine = [STYLE_ID, DYNAMIC_ID].map((id) => this.ownSheets[id]).filter(Boolean);
      const list = [...this.root.adoptedStyleSheets];
      const tail = list.slice(list.length - mine.length);
      if (tail.length === mine.length && tail.every((s, i) => s === mine[i])) return;
      this.root.adoptedStyleSheets = [...list.filter((s) => !mine.includes(s)), ...mine];
    }

    /** Starts a child engine for every shadow root under `node` that doesn't have one yet. */
    discoverShadows(node) {
      if (!node.querySelectorAll) return;
      const visit = (el) => {
        const sr = el.openOrClosedShadowRoot || el.shadowRoot;  // openOrClosedShadowRoot: Firefox extensions only
        if (!sr || this.children.has(sr)) return;
        const child = new Engine(sr, this.fetchCSS, { shadow: true });
        this.children.set(sr, child);
        child.start({ force: true });
      };
      if (node.nodeType === 1) visit(node);
      for (const el of node.querySelectorAll("*")) visit(el);
      try {
        for (const el of node.querySelectorAll(":not(:defined)")) {
          const name = el.localName;
          // Wait once per name. An element whose definition exists but failed to upgrade
          // stays ":not(:defined)" forever; waiting again would resolve at once, every time.
          if (this.waitingFor.has(name) || this.win.customElements.get(name)) continue;
          this.waitingFor.add(name);
          this.win.customElements.whenDefined(name).then(() => {
            this.waitingFor.delete(name);
            if (this.active) this.discoverShadows(this.root);
          });
        }
      } catch (e) { /* no custom elements here */ }
      for (const [sr, child] of this.children) {
        if (!sr.host || !sr.host.isConnected) { child.stop(); this.children.delete(sr); }
      }
      this.status.shadowRoots = this.countShadowRoots();
    }

    countShadowRoots() {
      let n = 0;
      for (const child of this.children.values()) n += 1 + child.countShadowRoots();
      return n;
    }

    async apply() {
      if (this.sheetsDirty) {
        this.sheetsDirty = false;
        this.blendScan = Math.max(this.blendScan, SCAN.document);  // the selectors may have changed
        const css = await this.buildSheets();
        if (!this.active) return;
        this.setStyle(STYLE_ID, css);
      }
      if (this.dynamicDirty) {
        this.dynamicDirty = false;
        this.setStyle(DYNAMIC_ID, this.buildDynamic());
      }
      if (this.active && !this.shadow && !this.doc.documentElement.hasAttribute(GATE_ATTR)) {
        this.doc.documentElement.setAttribute(GATE_ATTR, "");
        this.dropPlaceholder();  // the real dark styles are in place now
        if (this.status.darkAtMs === undefined) this.status.darkAtMs = Math.round(performance.now());
      }
      // Same microtask, so a blended photo never shows up dark.
      if (this.active && !this.shadow) {
        const scan = this.blendScan;
        this.blendScan = SCAN.added;
        if (this.checkBlends(scan)) { this.dynamicDirty = false; this.setStyle(DYNAMIC_ID, this.buildDynamic()); }
      }
    }

    /**
     * Re-applies on the next microtask: after the current script or DOM change but before the
     * browser paints, so new content never shows up light.
     */
    schedule({ sheets = false, dynamic = false } = {}) {
      if (sheets) this.sheetsDirty = true;
      if (dynamic) this.dynamicDirty = true;
      if (this.queued || !this.active) return;
      this.queued = true;
      queueMicrotask(() => {
        this.queued = false;
        if (this.active) this.apply();
      });
    }

    /** Called by the page hooks whenever a stylesheet changes through the CSSOM. */
    notifyStylesChanged() {
      if (!this.active) return;
      this.schedule({ sheets: true });
      for (const child of this.children.values()) child.notifyStylesChanged();
    }

    async start({ force = false, placeholder = null } = {}) {
      if (this.active) return;
      if (!this.shadow) {
        // Look at the page without our placeholder (same task, so nothing paints in between).
        if (placeholder) placeholder.media = "not all";
        const dark = !force && this.looksDark();
        if (placeholder) placeholder.media = "screen";
        this.placeholder = placeholder;
        if (dark) {
          this.dropPlaceholder();
          this.status = { state: "already-dark" };
          return;
        }
      }
      this.active = true;
      this.status = { state: "active" };
      this.svgColours = new WeakMap();
      this.stats = { rules: 0, variables: 0, dropped: 0 };
      this.scanElements(this.shadow ? this.root : this.doc.documentElement);
      this.sheetsDirty = this.dynamicDirty = true;
      await this.apply();
      this.discoverShadows(this.root);
      this.observe();
      if (!this.shadow) this.scheduleSafetyNet(300);
    }

    dropPlaceholder() {
      if (this.placeholder) { this.placeholder.remove(); this.placeholder = null; }
    }

    stop(state = "off") {
      this.active = false;
      this.dropPlaceholder();
      clearTimeout(this.netTimer);
      clearInterval(this.poll);
      if (this.observer) this.observer.disconnect();
      for (const child of this.children.values()) child.stop();
      this.children.clear();
      if (this.shadow) {
        const mine = Object.values(this.ownSheets);
        try { this.root.adoptedStyleSheets = [...this.root.adoptedStyleSheets].filter((s) => !mine.includes(s)); } catch (e) { /* gone */ }
        this.ownSheets = {}; this.ownCss = {};
      } else {
        this.doc.documentElement.removeAttribute(GATE_ATTR);
        for (const id of [STYLE_ID, DYNAMIC_ID]) { const el = this.doc.getElementById(id); if (el) el.remove(); }
      }
      for (const el of this.root.querySelectorAll(`[${ID_ATTR}],[${FIX_ATTR}],[${BLEND_ATTR}]`)) {
        el.removeAttribute(ID_ATTR); el.removeAttribute(FIX_ATTR); el.removeAttribute(BLEND_ATTR);
      }
      this.elements.clear();
      this.blends.clear();
      this.blendChecked = new WeakSet();
      this.blendWaiting.clear();
      this.blendAdded = [];
      this.blendScan = SCAN.document;
      this.elementIds = new WeakMap();
      this.fixes.clear();
      this.status = { state };
    }

    observe() {
      const isSheetNode = (n) => n.nodeType === 1 && (n.localName === "style" || (n.localName === "link" && /stylesheet/i.test(n.rel || "")));
      const ours = (n) => n.nodeType === 1 && OWN_IDS.has(n.id);
      this.observer = new this.win.MutationObserver((records) => {
        let sheets = false, dynamic = false, added = 0;
        for (const r of records) {
          if (r.type === "attributes") {
            if (r.target === this.doc.documentElement && r.attributeName === GATE_ATTR) {
              if (!r.target.hasAttribute(GATE_ATTR)) dynamic = true;  // someone removed it: re-add
              continue;
            }
            if (this.updateElement(r.target)) dynamic = true;
          } else if (r.type === "characterData") {
            const p = r.target.parentNode;
            if (p && p.localName === "style" && !ours(p)) sheets = true;
          } else {
            if (ours(r.target)) continue;
            if (r.target.localName === "style") sheets = true;
            for (const n of r.addedNodes) {
              if (n.nodeType !== 1 || ours(n)) continue;
              if (isSheetNode(n) || n.querySelector("style,link[rel~=stylesheet]")) sheets = true;
              if (this.scanElements(n)) dynamic = true;
              this.discoverShadows(n);
              if (!this.shadow) this.blendAdded.push(n);
              added++;
            }
            for (const n of r.removedNodes) {
              if (ours(n)) { sheets = dynamic = true; continue; }
              if (isSheetNode(n)) sheets = true;
            }
          }
        }
        if (sheets || dynamic || added) this.schedule({ sheets, dynamic });  // added: checkBlends
        if (added > 20 && !this.shadow) this.scheduleSafetyNet(1000);
      });
      this.observer.observe(this.root, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["style", "bgcolor", "color", "text", "fill", "stroke", GATE_ATTR],
      });
      if (!this.listening) {
        this.listening = true;
        // Stylesheets that finish loading after we started.
        this.root.addEventListener("load", (e) => {
          if (!this.active) return;
          if (e.target.localName === "link") this.schedule({ sheets: true });
          else if (e.target.localName === "img" && this.blendWaiting.delete(e.target)) {
            // A photo set aside before it was laid out: look at it, and only it, again.
            this.blendAdded.push(e.target);
            this.schedule();
          }
        }, true);
      }
      // Rules added with insertRule() (CSS-in-JS) don't show up as DOM mutations.
      if (this.shadow) return;  // the document's poll covers its shadow roots
      this.poll = setInterval(() => {
        if (!this.active) return;
        const pollStart = performance.now();
        try { this.pollOnce(); } finally {
          const ms = performance.now() - pollStart;
          this.status.checkMs = Math.round(ms * 10) / 10;
        }
      }, 5000);
    }

    pollOnce() {
      if (!this.shadow) { this.blendScan = SCAN.full; this.schedule(); }  // checkBlends: a class may have changed a blend or a backdrop
      for (const child of this.children.values()) if (child.active) child.pollOnce();
      {
        if (!this.shadow || this.root.host.isConnected) this.discoverShadows(this.root);
        if (this.shadow && Object.keys(this.ownSheets).length) this.adoptOwnSheets();
        for (const sheet of this.sheets()) {
          let count;
          try { count = sheet.cssRules.length; } catch (e) { continue; }
          const cached = this.sheetCache.get(sheet);
          if (!cached || cached.count !== count) { this.schedule({ sheets: true }, 0); return; }
        }
      }
    }

    // Blended images ------------------------------------------------------------------------

    /**
     * Elements drawn with a darkening blend mode (multiply...) over a background we darkened: a
     * product photo on white in a grey box, whose white takes the box's grey. On our dark box the
     * whole photo turns nearly black. If the photo fills its box, the box holds no text and the
     * mode leaves a photo on white as it is, the box is made white; otherwise the element is drawn
     * without the blend. Backdrops the site made dark itself are left alone (see darkenedByUs).
     * Full passes (the poll) decide each override again, so it follows the page:
     * its blend, its box. Returns true if the overrides changed.
     */
    checkBlends(scan) {
      const started = performance.now();
      try { return this.checkBlendsPass(scan); } finally {
        // Runs before paint on every batch of DOM changes: time and memory are watched (popup Details).
        const ms = Math.round((performance.now() - started) * 10) / 10;
        const st = this.status;
        st.blendRuns = (st.blendRuns || 0) + 1;
        st.blendMs = ms;
        st.blendMaxMs = Math.max(st.blendMaxMs || 0, ms);
        st.blends = this.blends.size;
        st.blendCssBytes = this.blends.size ? this.blendRules().length : 0;
        st.blendWaiting = this.blendWaiting.size;
        st.blendSelectors = this.blendSelectors.length;
      }
    }

    /** Keeps the selectors a query can use; a stylesheet may hold ones it can't (:host, pseudo-elements). */
    setBlendSelectors(blend, darkBg) {
      const probe = this.doc.createDocumentFragment();
      const valid = (sel) => {
        try { probe.querySelector(sel); return true; } catch (e) {
          if (e.name !== "SyntaxError") throw e;
          this.status.blendSelectorsSkipped = (this.status.blendSelectorsSkipped || 0) + 1;
          return false;
        }
      };
      this.blendSelectors = [...blend].filter(valid);
      this.blendQuery = [...this.blendSelectors, INLINE_BLEND].join(",");
      // :is() takes a forgiving list: one selector it can't match doesn't void the others.
      this.darkBgSelectors = darkBg.size ? `:is(${[...darkBg].join(",")})` : "";
    }

    /**
     * The two override rules, shared by every element marked with their kind. Plain on purpose:
     * conditions on the page's blend selectors (:has(:is(...))) cost about 500 ms a batch with 200
     * blend rules (tests/pages/blendgrid.html); full passes take an override off instead.
     */
    blendRules() {
      return `${GATE} [${BLEND_ATTR}="frame"]{background-color:${BLEND_NEUTRAL} !important}`
        + `${GATE} [${BLEND_ATTR}="unblend"]{mix-blend-mode:normal !important}`;
    }

    checkBlendsPass(scan) {
      const query = this.blendQuery;
      let changed = scan === SCAN.full ? this.reviewBlends() : false;
      // After a rebuild a waiting element's backdrop may be ours now: look at those again too.
      const candidates = new Set(scan >= SCAN.document ? this.blendWaiting : []);
      const consider = (el) => { if (!this.blendChecked.has(el) && !this.blendWaiting.has(el)) candidates.add(el); };
      const roots = scan >= SCAN.document ? [this.doc] : this.blendAdded.filter((n) => n.isConnected);
      this.blendAdded = [];
      for (const root of roots) {
        if (root.nodeType === 1 && root.matches(query)) consider(root);
        for (const el of root.querySelectorAll(query)) consider(el);
      }
      // The style and layout the browser owes before paint (after a rebuild: the whole page), paid
      // by the first read: timed apart, since it isn't the check's own work.
      if (candidates.size) {
        const t = performance.now();
        this.doc.documentElement.getBoundingClientRect();
        this.status.blendLayoutMs = Math.round(performance.now() - t);
      }
      // Read everything first, then write: an override written between two reads would make the
      // next read restyle the page (about 1 ms a photo on philips.ch).
      const verdicts = [...candidates].map((el) => [el, this.blendVerdict(el, null)]);
      for (const [el, verdict] of verdicts) {
        if (verdict === WAIT) { this.blendWaiting.add(el); continue; }
        this.blendWaiting.delete(el);
        this.blendChecked.add(el);
        changed = this.addBlendOverride(el, verdict) || changed;
      }
      return changed;
    }

    /**
     * How to show one element: WAIT (look again on a later pass), or { target, kind, mode }.
     * entry: its override, if any. Our "unblend" hides the page's blend from getComputedStyle:
     * while the page's rules still match, the mode it had when we decided stands. That is rule
     * matching, the same approximation as darkenedByUs: a rule that matches but doesn't apply now
     * (@media, :hover) keeps the override, which then only draws the photo as the page would.
     */
    blendVerdict(el, entry) {
      const { doc, win } = this;
      const hidden = entry && entry.kind === "unblend";
      const mode = hidden ? (el.matches(this.blendQuery) ? entry.mode : "normal") : win.getComputedStyle(el).mixBlendMode;
      // Not blended now (a media query or class may switch it on), or not laid out yet (a lazy image).
      if (!DARKENING.test(mode)) return WAIT;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return WAIT;
      const { box, image, gradient } = backdrop(composedParent(el), win);
      // Not on a background we darkened (a picture, or a colour of the site's own): a later
      // stylesheet or class may change that.
      if (image || !box || !this.darkenedByUs(box)) return WAIT;
      const page = box === doc.body || box === doc.documentElement;
      // A gradient box keeps its gradient, and color-burn has no neutral backdrop: drop the blend.
      const frame = !page && !gradient && WHITE_KEEPS_PHOTO.test(mode) && this.framesOnly(box, r);
      return frame ? { target: box, kind: "frame", mode } : { target: el, kind: "unblend", mode };
    }

    /**
     * True if the background `box` shows comes from our dark copy: a rule of ours darkens a
     * background on it, its inline style was darkened, or it is <html> (our page default).
     * Not exact, and on purpose: the rule need not be the one the cascade picks, nor apply now
     * (@media, :hover), and any var() background counts as darkened, since which value a var()
     * holds depends on the element. Telling exactly would mean restyling the page without our
     * copy. So a box the site made dark can count as ours: its photo is then shown (on white, or
     * without the blend), where the site's own multiply on dark crushed it.
     */
    darkenedByUs(box) {
      if (box === this.doc.documentElement || this.inlineDarkBg.has(box)) return true;
      return !!this.darkBgSelectors && box.matches(this.darkBgSelectors);
    }

    addBlendOverride(image, { target, kind, mode }) {
      const known = this.blends.get(target);
      if (known) { known.images.add(new WeakRef(image)); return false; }  // a box framing several photos
      target.setAttribute(BLEND_ATTR, kind);
      this.blendChecked.add(target);
      this.blends.set(target, { kind, mode, images: new Set([new WeakRef(image)]) });
      return true;
    }

    /**
     * Decides every override again from the facts it was made from (a photo depending on it still
     * blends, its box is still ours, still filled, still without text). A photo for which they no
     * longer hold stops depending on it and is decided afresh on this pass; an override no photo
     * depends on is dropped. Reads all first, then writes. Forgets waiting elements that left.
     */
    reviewBlends() {
      for (const el of this.blendWaiting) if (!el.isConnected) this.blendWaiting.delete(el);
      const reviews = [...this.blends].map(([target, entry]) => [target, entry, [...entry.images].map((ref) => {
        const image = ref.deref();
        const live = target.isConnected && image && image.isConnected;
        const verdict = live ? this.blendVerdict(image, entry) : WAIT;
        return { ref, image, holds: verdict !== WAIT && verdict.target === target && verdict.kind === entry.kind };
      })]);
      let changed = false;
      for (const [target, entry, photos] of reviews) {
        for (const { ref, image, holds } of photos) {
          if (holds) continue;
          entry.images.delete(ref);
          if (image) this.blendChecked.delete(image);
        }
        if (entry.images.size) continue;
        this.blends.delete(target);
        target.removeAttribute(BLEND_ATTR);
        this.blendChecked.delete(target);
        this.status.blendsDropped = (this.status.blendsDropped || 0) + 1;
        changed = true;
      }
      return changed;
    }

    /**
     * True if the image covers the whole box (on the device pixel grid) and the box holds no
     * visible text. Measured on philips.ch: each of its 50 boxes that only frame a photo has the
     * photo's size exactly; its boxes with text are 50 times larger than their photo or more.
     */
    framesOnly(box, r) {
      const b = box.getBoundingClientRect();
      const px = (v) => Math.round(v * this.win.devicePixelRatio);
      if (px(r.left) > px(b.left) || px(r.top) > px(b.top) || px(r.right) < px(b.right) || px(r.bottom) < px(b.bottom)) return false;
      const walker = this.doc.createTreeWalker(box, this.win.NodeFilter.SHOW_TEXT);
      for (let n; (n = walker.nextNode());) {
        if (!n.data.trim()) continue;
        const p = n.parentElement;
        if (!p || p.closest("style,script,noscript,template")) continue;
        if (!p.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const colour = parseColor(this.win.getComputedStyle(p).color);
        if (colour && colour.a === 0) continue;
        const pr = p.getBoundingClientRect();
        if (pr.width > VISUALLY_HIDDEN_PX && pr.height > VISUALLY_HIDDEN_PX) return false;
      }
      return true;
    }

    // Readability safety net --------------------------------------------------------------

    scheduleSafetyNet(delay = 1200) {
      const since = performance.now() - (this.lastNet || -1e9);
      clearTimeout(this.netTimer);
      this.netTimer = setTimeout(() => {
        const run = () => { this.lastNet = performance.now(); this.safetyNet(); };
        if (this.win.requestIdleCallback) this.win.requestIdleCallback(run, { timeout: 2000 }); else run();
      }, Math.max(delay, 5000 - since));
    }

    /**
     * Finds text the dark copy made hard to read (for example dark text on a background we
     * couldn't convert) and gives it a readable colour.
     */
    safetyNet() {
      if (!this.active || this.shadow || !this.doc.body) return;
      const started = performance.now();
      try { this.safetyNetPass(); } finally { this.status.netMs = Math.round(performance.now() - started); }
    }

    safetyNetPass() {
      const { doc, win } = this;
      const walker = doc.createTreeWalker(doc.body, win.NodeFilter.SHOW_TEXT);
      const seen = new Set();
      let checked = 0, added = 0, node;
      const bgCache = new Map();
      while ((node = walker.nextNode()) && checked < 300) {
        if (!node.data.trim()) continue;
        const el = node.parentElement;
        if (!el || seen.has(el) || el.hasAttribute(FIX_ATTR) || el.closest("style,script,noscript,svg")) continue;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        if (!rect.width || rect.bottom < 0 || rect.top > win.innerHeight) continue;  // visible text only
        checked++;
        const cs = win.getComputedStyle(el);
        if (cs.visibility === "hidden" || parseFloat(cs.fontSize) < 6) continue;
        const fg = parseColor(cs.color);
        if (!fg || fg.a < 0.25) continue;
        const parent = el.parentElement;
        let bg = parent && bgCache.has(parent) && !win.getComputedStyle(el).backgroundColor.match(/[1-9]/) ? bgCache.get(parent) : undefined;
        if (bg === undefined) bg = backgroundBehind(el, win);
        bgCache.set(el, bg);
        if (!bg) continue;
        if (contrast(blend(fg, bg), bg) >= 2) continue;
        const id = nextId++;
        el.setAttribute(FIX_ATTR, String(id));
        const target = bg.luminance < 0.2 ? fg.adjusted("text").css() : "#1a1a1a";
        this.fixes.set(id, `${GATE} [${FIX_ATTR}="${id}"]{color:${target} !important;-webkit-text-fill-color:${target} !important}`);
        added++;
      }
      if (added) {
        this.status.fixes = (this.status.fixes || 0) + added;
        this.schedule({ dynamic: true }, 0);
      }
    }
  }

  root.NocturneEngine = { Engine, convertValue, convertCustomProperty, rewriteTokens, scoped, GATE_ATTR, STYLE_ID, DYNAMIC_ID };
})(typeof globalThis !== "undefined" ? globalThis : this);
