// Any Google Fonts family, chosen per property for headings and/or body text.
//
// The catalogue (google-fonts-catalog.ts) is the allowlist: a family name is
// only ever accepted if it is in it, exactly. The files are mirrored into R2 on
// first use (google-fonts.server.ts) and served from our own origin, so the CSP
// stays `font-src 'self'` and a guest's browser never contacts Google.
//
// Pure module: safe in validators, the admin picker and tests.

import { GOOGLE_FONTS_CATALOG } from "./google-fonts-catalog";

export type GoogleFontCategory = "sans" | "serif" | "display" | "handwriting" | "mono";

export interface GoogleFont {
  family: string;
  category: GoogleFontCategory;
  /** The upright weights we load — those of 400/500/600/700 the family ships. */
  weights: string[];
}

const CATEGORY: Record<string, GoogleFontCategory> = {
  s: "sans",
  r: "serif",
  d: "display",
  h: "handwriting",
  m: "mono",
};

let parsed: GoogleFont[] | null = null;
let byName: Map<string, GoogleFont> | null = null;

/** Every family, in catalogue order. Parsed once per isolate (plain data, not a
 *  promise, so nothing in flight is shared across requests). */
export function googleFonts(): GoogleFont[] {
  if (!parsed) {
    parsed = GOOGLE_FONTS_CATALOG.split("\n").map((line) => {
      const [family, cat, weights] = line.split("|");
      return { family, category: CATEGORY[cat] ?? "sans", weights: weights.split(",") };
    });
  }
  return parsed;
}

/** The catalogue entry for a family name, matched case-insensitively and
 *  trimmed (so "barlow " finds Barlow), or undefined when it isn't a Google
 *  font. The returned `family` is the canonical spelling — store that. */
export function findGoogleFont(name: unknown): GoogleFont | undefined {
  if (typeof name !== "string") return undefined;
  if (!byName) byName = new Map(googleFonts().map((f) => [f.family.toLowerCase(), f]));
  return byName.get(name.trim().replace(/\s+/g, " ").toLowerCase());
}

/** A stable, path-safe id for a family: "Barlow Semi Condensed" → "barlow-semi-condensed". */
export function googleFontId(family: string): string {
  return family
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

const FALLBACK: Record<GoogleFontCategory, string> = {
  sans: "system-ui, sans-serif",
  serif: "ui-serif, Georgia, serif",
  display: "system-ui, sans-serif",
  handwriting: "cursive",
  mono: "ui-monospace, monospace",
};

/** The CSS font-family value for a family: the face, then a system fallback of
 *  the same kind, so a missing glyph (Thai, say) falls back to something alike. */
export function googleFontStack(font: GoogleFont): string {
  return `"${font.family}", ${FALLBACK[font.category]}`;
}

/** Google's css2 URL for the weights we use, with font-display: swap. */
export function googleCss2Url(font: GoogleFont): string {
  const family = encodeURIComponent(font.family).replace(/%20/g, "+");
  return `https://fonts.googleapis.com/css2?family=${family}:wght@${font.weights.join(";")}&display=swap`;
}

/** Where a mirrored file is stored in the images bucket, and served from as
 *  `/images/<key>`. Outside every property image root (image-paths.ts), so the
 *  property image GC can never delete a font another hotel is using. */
export const GOOGLE_FONT_PREFIX = "gfonts";

const GSTATIC = /https:\/\/fonts\.gstatic\.com\/[A-Za-z0-9/_.-]+\.woff2/g;

export interface MirrorPlan {
  /** Rules ready to inline: Google's, with every file pointing at our origin. */
  css: string;
  /** What to download: source URL → bucket key. */
  files: { url: string; key: string }[];
}

/**
 * Turns Google's css2 response into our own @font-face rules plus the list of
 * files to copy. Only `fonts.gstatic.com` woff2 URLs are accepted: anything
 * else in a `url()` — or a rule with no file at all — fails the whole family
 * rather than shipping a face that points somewhere we didn't vet.
 */
export function planMirror(font: GoogleFont, css: string): MirrorPlan {
  if (!css.includes("@font-face")) throw new Error(`No font faces returned for ${font.family}.`);
  // Inlined into a <style> element, where "<" could close it. Google's rules
  // never contain one; if they ever do, refuse rather than escape and guess.
  if (css.includes("<")) throw new Error(`Unexpected font rules for ${font.family}.`);
  const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1].replace(/^['"]|['"]$/g, ""));
  if (!urls.length) throw new Error(`No font files returned for ${font.family}.`);
  for (const u of urls) {
    GSTATIC.lastIndex = 0;
    const m = GSTATIC.exec(u);
    if (!m || m[0] !== u) throw new Error(`Unexpected font source for ${font.family}.`);
  }
  const id = googleFontId(font.family);
  const files = new Map<string, string>();
  const rewritten = css.replace(GSTATIC, (url) => {
    // Google's file names are content hashes; keep the last two path segments
    // so two weights can never collide on one name.
    const name = url.split("/").slice(-2).join("-");
    const key = `${GOOGLE_FONT_PREFIX}/${id}/${name}`;
    files.set(url, key);
    return `/images/${key}`;
  });
  return {
    css: rewritten
      .replace(/\/\*[^*]*\*\//g, "")
      .replace(/\s*\n\s*/g, "")
      .trim(),
    files: [...files].map(([url, key]) => ({ url, key })),
  };
}

/** The chosen Google families, if any (unknown names read as unset). */
export function customFontFamilies(input: { fontHeading?: string | null; fontBody?: string | null }): {
  heading?: GoogleFont;
  body?: GoogleFont;
} {
  return { heading: findGoogleFont(input.fontHeading), body: findGoogleFont(input.fontBody) };
}
