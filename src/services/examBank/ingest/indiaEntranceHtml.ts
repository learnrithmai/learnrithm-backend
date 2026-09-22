/**
 * India-entrance content converters — pure HTML + MathJax-SVG → plain-text
 * helpers for the ExamSide transport (used by ingest/indiaEntrance.ts).
 *
 * ExamSide serves question bodies as HTML whose inline math is PRE-RENDERED
 * MathJax v3 SVG (`<mjx-container><svg>…</svg></mjx-container>`), with no
 * LaTeX source in the payload. The SVG is machine-generated and preserves the
 * original MathML node tree in `data-mml-node` attributes (`mi`, `mn`, `mo`,
 * `mfrac`, `msqrt`, `msup`, `mtable`, …) and the exact glyph code points in
 * `<use data-c="…">` (hex) / `<text>` bodies — enough structure to rebuild a
 * readable linear form ("(1+√(3+x))/2", "x²", "v⃗").
 *
 * Everything here is dependency-free and side-effect-free so it can be unit
 * tested (see __tests__/indiaEntrance.test.ts) and reused by other ingesters
 * if they ever meet the same markup.
 */

// ─── HTML entities ─────────────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
  deg: "°",
  times: "×",
  divide: "÷",
  minus: "−",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  sup2: "²",
  sup3: "³",
  micro: "µ",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  Delta: "Δ",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  omega: "ω",
  Omega: "Ω",
  phi: "φ",
  infin: "∞",
  plusmn: "±",
  radic: "√",
  asym: "≈",
  ne: "≠",
  le: "≤",
  ge: "≥",
  arrow: "→",
  harr: "↔",
  trade: "™",
  copy: "©",
  reg: "®",
};

/** Minimal entity decoder — covers everything ExamSide markup uses. */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

// ─── MathJax SVG → linear text ──────────────────────────────────────────────

/**
 * Unicode Mathematical Alphanumeric Symbol blocks (U+1D400–U+1D7FF), as
 * [start, base] pairs where base is the 26-letter ASCII run the block maps to.
 * MathJax italic variables (𝑥 = U+1D465) and bold vectors (𝐀 = U+1D400)
 * become plain ASCII so stored text stays searchable and readable.
 */
const MATH_ALPHA_BLOCKS: ReadonlyArray<readonly [number, string]> = [
  [0x1d400, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], // bold A–Z
  [0x1d41a, "abcdefghijklmnopqrstuvwxyz"], // bold a–z
  [0x1d434, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], // italic A–Z
  [0x1d44e, "abcdefg"], // italic a–g (italic h lives at U+210E, below)
  [0x1d456, "ijklmnopqrstuvwxyz"], // italic i–z (U+1D455 is reserved)
  [0x1d468, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], // bold-italic A–Z
  [0x1d482, "abcdefghijklmnopqrstuvwxyz"], // bold-italic a–z
  [0x1d6a8, "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ"], // bold Greek upper
  [0x1d6c2, "αβγδεζηθικλμνξοπρςστυφχψω"], // bold Greek lower
];

/** Map Mathematical Alphanumeric Symbols (U+1D400–U+1D7FF) back to base letters. */
function demathematicalize(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (code === 0x210e) return "h"; // italic h (Planck constant)
  if (code < 0x1d400 || code > 0x1d7ff) return char;
  for (const [start, base] of MATH_ALPHA_BLOCKS) {
    if (code >= start && code < start + base.length) return base[code - start] ?? char;
  }
  return char;
}

/**
 * MathJax renders digits via the normal region and letters via italic regions;
 * both decode straight through `data-c` (hex code point) with the alphanumeric
 * block folded back to ASCII above.
 */
function glyphFromDataC(code: string): string {
  const point = parseInt(code, 16);
  if (!Number.isFinite(point)) return "";
  return demathematicalize(String.fromCodePoint(point));
}

interface SvgNode {
  /** data-mml-node value ("mi", "mfrac", …) — "" for anonymous groups. */
  kind: string;
  children: SvgNode[];
  /** Glyph text gathered from <use>/<text> leaves. */
  text: string;
  /**
   * Child indices a <rect> divider appeared AFTER — MathJax draws fraction
   * bars and radical overbars as <rect>, positioned between the numerator
   * and denominator child <g>s of an mfrac.
   */
  bars: number[];
}

const TAG_RE = /<(\/?)([a-zA-Z][-a-zA-Z0-9]*)((?:\s+[^<>]*?)?)(\/?)>/g;
const ATTR_RE = /([a-zA-Z-]+)\s*=\s*"([^"]*)"/g;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(ATTR_RE)) attrs[match[1] ?? ""] = match[2] ?? "";
  return attrs;
}

/**
 * Minimal well-formed-SVG parser: builds the <g data-mml-node> nesting tree
 * with <use data-c>/<text> glyph leaves and <rect> bar markers. MathJax output
 * is machine-generated and always well-formed, so no error recovery is needed.
 */
function parseSvgTree(svgInner: string): SvgNode {
  const root: SvgNode = { kind: "", children: [], text: "", bars: [] };
  const stack: SvgNode[] = [root];
  TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_RE.exec(svgInner)) !== null) {
    const closing = match[1] === "/";
    const tag = match[2] ?? "";
    const selfClosing = match[4] === "/";
    const attrs = parseAttrs(match[3] ?? "");
    const top = stack[stack.length - 1] ?? root;

    if (tag === "g" && !closing) {
      const node: SvgNode = { kind: attrs["data-mml-node"] ?? "", children: [], text: "", bars: [] };
      top.children.push(node);
      if (!selfClosing) stack.push(node);
    } else if (tag === "g" && closing) {
      if (stack.length > 1) stack.pop();
    } else if (tag === "use") {
      const dataC = attrs["data-c"];
      if (dataC) top.text += glyphFromDataC(dataC);
    } else if (tag === "rect") {
      top.bars.push(top.children.length);
    } else if (tag === "text" && !closing && !selfClosing) {
      // <text …>body</text> — capture the body up to the closing tag.
      const closeAt = svgInner.indexOf("</text>", TAG_RE.lastIndex);
      const body = closeAt < 0 ? "" : svgInner.slice(TAG_RE.lastIndex, closeAt);
      top.text += decodeHtmlEntities(body.replace(/<[^>]+>/g, ""));
      if (closeAt >= 0) TAG_RE.lastIndex = closeAt + "</text>".length;
    } else if (tag === "br" && !closing) {
      top.text += " ";
    }
  }
  return root;
}

/** MathML node kinds that only group their children. */
const TRANSPARENT = new Set(["math", "mrow", "semantics", "annotation", "mstyle", "mpadded", "TeXAtom", "maction", "mphantom", "mspace", "mglyph"]);

/** Empty node constant for safe indexing. */
const EMPTY_NODE: SvgNode = { kind: "", children: [], text: "", bars: [] };

/** Render a parsed MathML node subtree as linear text. */
function renderNode(node: SvgNode): string {
  const kids = node.children.map(renderNode).filter((part) => part !== "");

  switch (node.kind) {
    case "mfrac": {
      // MathJax wraps each side of an mfrac in exactly ONE scaled child g
      // (TeXAtom/mrow/mn/…) and draws the <rect> bar AFTER both, so the split
      // is children[0] | children[1]. Fall back to the bar position only when
      // the sides are not single-child (unwrapped/denormal structures).
      let num = "";
      let den = "";
      if (node.children.length >= 2) {
        num = renderNode(node.children[0] ?? EMPTY_NODE);
        den = renderNode(node.children[1] ?? EMPTY_NODE);
      } else {
        const barAt = node.bars[0] ?? node.children.length;
        num = node.children.slice(0, barAt).map(renderNode).filter(Boolean).join("");
        den = node.children.slice(barAt).map(renderNode).filter(Boolean).join("");
      }
      if (!num || !den) return [num, den].filter(Boolean).join("/");
      const simple = (part: string): boolean => /^[A-Za-z0-9.]+$/.test(part);
      return simple(num) && simple(den) ? `${num}/${den}` : `(${num})/(${den})`;
    }
    case "msqrt":
    case "mroot": {
      const body = node.children.filter((child) => child.kind !== "mo" || !child.text.includes("√")).map(renderNode).filter(Boolean).join("");
      return body ? `√(${body})` : "√";
    }
    case "msup":
    case "msub":
    case "msubsup": {
      const parts = node.children.map(renderNode).filter(Boolean);
      if (parts.length === 0) return "";
      const base = parts[0] ?? "";
      if (node.kind === "msup") return `${base}^(${parts.slice(1).join("")})`;
      if (node.kind === "msub") return `${base}_(${parts.slice(1).join("")})`;
      return `${base}_(${parts[1] ?? ""})^(${parts.slice(2).join("")})`;
    }
    case "mover":
    case "munder": {
      const parts = node.children.map(renderNode).filter(Boolean);
      const base = parts[0] ?? "";
      const accent = parts.slice(1).join("");
      if (!accent) return base;
      return node.kind === "mover" ? `${base}${accent}` : `${base}_${accent}`;
    }
    case "mtable": {
      const rows = node.children
        .map((row) => row.children.map(renderNode).filter(Boolean).join(" "))
        .filter(Boolean);
      return rows.length > 0 ? `[${rows.join("; ")}]` : "";
    }
    case "mtext":
    case "mi":
    case "mn":
    case "mo": {
      const glyph = node.text.trim();
      if (!glyph) return kids.join("");
      // Tighten common operators for readability.
      if (glyph === "−" || glyph === "-") return "-";
      return glyph;
    }
    default: {
      if (TRANSPARENT.has(node.kind)) {
        const joined = kids.join("");
        if (node.kind === "mspace") return ` ${joined} `;
        return joined + (node.text ? node.text : "");
      }
      // Unknown structure: keep whatever text/glyphs survived so the caller's
      // garbage gates (not this renderer) decide whether it is unusable.
      return [node.text.trim(), ...kids].filter(Boolean).join("");
    }
  }
}

/** Squeeze cosmetic spacing around operators inside rendered math. */
function tidyMath(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/ *\^ *\( *\)/g, "")
    .replace(/ *\( *\) */g, "()")
    .trim();
}

/**
 * Convert one `<mjx-container>…</mjx-container>` block to linear text.
 * Returns "" when nothing survived (a pure-graphics container).
 */
export function mathJaxContainerToText(containerHtml: string): string {
  const inner = containerHtml.replace(/^<mjx-container[^>]*>/, "").replace(/<\/mjx-container>$/, "");
  if (!inner.includes("data-mml-node")) return "";
  return tidyMath(renderNode(parseSvgTree(inner)));
}

// ─── Full question-body conversion ──────────────────────────────────────────

/** Convert an HTML <table> (Match-List I/II layouts) to compact text lines. */
function tableToText(tableHtml: string): string {
  const rows = [...tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rendered = rows
    .map((row) => {
      const cells = [...(row[1] ?? "").matchAll(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)].map((cell) =>
        innerHtmlToText(cell[1] ?? "")
      );
      return cells.filter(Boolean).join(" ");
    })
    .filter(Boolean);
  return rendered.join("; ");
}

/**
 * Strip tags + decode entities + collapse whitespace. Inline math containers
 * are converted first; <img> is deliberately LEFT as a marker so the caller's
 * figure-ref gate can reject the question (hard rule: never guess a figure).
 */
function innerHtmlToText(html: string): string {
  let out = html;
  // Inline math → linear text (mark empties so the gate can reject).
  out = out.replace(/<mjx-container[\s\S]*?<\/mjx-container>/g, (container) => {
    const math = mathJaxContainerToText(container);
    return math ? ` ${math} ` : " ▁ ";
  });
  // Tables → text before generic tag stripping.
  out = out.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, table: string) => ` ${tableToText(table)} `);
  // Structural tags → separators. The img marker uses angle-bracket glyphs so
  // the generic tag stripper below cannot eat it.
  out = out
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, " ")
    .replace(/<img\b[^>]*>/gi, " ⟨img⟩ ");
  out = out.replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(out).replace(/\s+/g, " ").trim();
}

/** Public stem/option/explanation converter. */
export function examsideHtmlToText(html: string): string {
  return innerHtmlToText(html);
}

/** True when the (converted) text still carries an image marker. */
export function hasImageMarker(text: string): boolean {
  return text.includes("⟨img⟩");
}

/** True when the text carries an unrenderable-math placeholder. */
export function hasUnrenderedMath(text: string): boolean {
  return text.includes("▁");
}

/**
 * Make a converted string safe for MongoDB BSON (valid UTF-8 only):
 *  - replace LONE surrogate halves (MathJax can emit them via stray glyph
 *    code points) with U+FFFD — valid surrogate pairs are untouched because
 *    for…of iterates full code points;
 *  - drop C0/C1 control characters except tab and newline;
 *  - collapse the result's whitespace runs.
 * A single lone surrogate in one field kills the whole createMany batch, so
 * every stem/option/explanation passes through here before hashing/storing.
 */
export function sanitizeForBson(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) out += "�"; // lone surrogate half
    else if (code < 32 && code !== 9 && code !== 10) continue; // C0 minus \t \n
    else if (code === 127 || (code >= 128 && code <= 159)) continue; // DEL + C1
    else out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** True when a string still cannot round-trip as UTF-8 (paranoia gate). */
export function hasInvalidUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      const isHigh = code <= 0xdbff;
      const next = value.charCodeAt(i + 1);
      const nextIsLow = next >= 0xdc00 && next <= 0xdfff;
      if (isHigh ? !nextIsLow : true) return true; // lone high OR lone low
      i++; // skip the paired low half
    }
  }
  return false;
}
