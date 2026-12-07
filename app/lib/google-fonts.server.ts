// Mirrors a Google Fonts family into R2 the first time any property picks it,
// and serves its @font-face rules to the guest pages.
//
// Why mirror rather than link: loading from fonts.googleapis.com sends every
// guest's IP to Google during head parse — the LG München exposure that no
// consent banner can gate (see scripts/fetch-fonts.mjs). Here the only contact
// with Google is this server, once per family, carrying no guest data.
//
// Storage: the files go in the images bucket under `gfonts/<id>/…` (served by
// routes/image.tsx as /images/…, same origin, so CSP `font-src 'self'` holds),
// and the rewritten rules in KV at `gfont:v1:<id>`. The KV record is written
// LAST, after every file is in R2, so its presence means the family is complete.
// Families are shared across properties and never deleted: a few hundred kB
// each, and one hotel's change of mind must not break another's page.

import { getConfigKV, getImagesBucket } from "./config.server";
import {
  customFontFamilies,
  findGoogleFont,
  googleCss2Url,
  googleFontId,
  googleFontStack,
  planMirror,
  type GoogleFont,
} from "./google-fonts";
import { OUTBOUND_FETCH_TIMEOUT_MS } from "./io-timeout";

/** A desktop Chrome UA: css2 serves woff2 + unicode-range subsets to modern
 *  browsers, and heavier unsubsetted formats to anything it doesn't recognise. */
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Bounds on one family. The largest (CJK families with ~100 subset files per
 *  weight) are refused rather than half-copied. */
const MAX_FILES = 160;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const PARALLEL = 6;

const kvKey = (id: string) => `gfont:v1:${id}`;

interface StoredFamily {
  family: string;
  css: string;
  files: number;
  bytes: number;
  fetchedAt: string;
}

/** Face CSS by family id, per isolate. A family's record never changes once
 *  written (the key is versioned), so a resolved STRING is safe to keep — never
 *  an in-flight promise, which would latch every later request onto one read. */
const faceCache = new Map<string, string>();

async function fetchOk(url: string): Promise<Response> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA },
    // Both hosts are fixed; a redirect would mean something we didn't vet.
    // Workers reject redirect: "error", so take it manually: a 3xx isn't `ok`
    // and fails below.
    redirect: "manual",
    signal: AbortSignal.timeout(OUTBOUND_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Google Fonts answered ${res.status}.`);
  return res;
}

/**
 * Makes sure `name` is mirrored, and returns its canonical catalogue entry.
 * Throws a message fit for the operator when the name isn't a Google font or
 * the copy fails; nothing is recorded in that case, so a retry starts clean.
 */
export async function ensureGoogleFont(name: string): Promise<GoogleFont> {
  const font = findGoogleFont(name);
  if (!font) throw new Error(`"${name}" isn't a Google Fonts family.`);
  const id = googleFontId(font.family);
  const kv = getConfigKV();
  if (faceCache.has(id) || (kv && (await kv.get(kvKey(id))))) return font;

  const bucket = getImagesBucket();
  if (!bucket || !kv) throw new Error("Font storage is not configured.");

  let plan;
  try {
    plan = planMirror(font, await (await fetchOk(googleCss2Url(font))).text());
  } catch (e) {
    throw new Error(`Couldn't load ${font.family} from Google Fonts. Try again in a moment. (${(e as Error).message})`);
  }
  if (plan.files.length > MAX_FILES) {
    throw new Error(`${font.family} is too large to use on the booking pages (${plan.files.length} files).`);
  }

  let total = 0;
  const queue = [...plan.files];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const bytes = new Uint8Array(await (await fetchOk(f.url)).arrayBuffer());
      if (bytes.byteLength > MAX_FILE_BYTES) throw new Error(`A ${font.family} file is too large.`);
      total += bytes.byteLength;
      if (total > MAX_TOTAL_BYTES) throw new Error(`${font.family} is too large to use on the booking pages.`);
      await bucket.put(f.key, bytes, {
        httpMetadata: { contentType: "font/woff2", cacheControl: "public, max-age=31536000, immutable" },
      });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL, plan.files.length) }, worker));
  } catch (e) {
    const msg = (e as Error).message;
    throw new Error(msg.includes(font.family) ? msg : `Couldn't copy ${font.family}. Try again in a moment. (${msg})`);
  }

  const record: StoredFamily = {
    family: font.family,
    css: plan.css,
    files: plan.files.length,
    bytes: total,
    fetchedAt: new Date().toISOString(),
  };
  await kv.put(kvKey(id), JSON.stringify(record));
  faceCache.set(id, plan.css);
  return font;
}

/** The @font-face rules for the given families, joined; missing or unmirrored
 *  ones contribute nothing (the page falls back to the stack's system face). */
export async function googleFontFaces(families: (GoogleFont | undefined)[]): Promise<string> {
  const ids = [...new Set(families.filter((f): f is GoogleFont => !!f).map((f) => googleFontId(f.family)))];
  if (!ids.length) return "";
  const kv = getConfigKV();
  const parts = await Promise.all(
    ids.map(async (id) => {
      const hit = faceCache.get(id);
      if (hit !== undefined) return hit;
      const raw = kv ? await kv.get(kvKey(id)).catch(() => null) : null;
      if (!raw) return "";
      try {
        const css = (JSON.parse(raw) as StoredFamily).css ?? "";
        if (css) faceCache.set(id, css);
        return css;
      } catch {
        return "";
      }
    }),
  );
  return parts.join("");
}

/** What a guest page needs for a property's chosen Google families: the CSS
 *  stacks (null = the pair's own face) and their @font-face rules. Strings
 *  only, so the guest bundle never needs the catalogue. */
export async function customFontsFor(input: { fontHeading?: string | null; fontBody?: string | null }): Promise<{
  heading: string | null;
  body: string | null;
  css: string | null;
}> {
  const { heading, body } = customFontFamilies(input);
  return {
    heading: heading ? googleFontStack(heading) : null,
    body: body ? googleFontStack(body) : null,
    css: (await googleFontFaces([heading, body])) || null,
  };
}

/** Test hook: forget what this isolate has cached. */
export function __resetGoogleFontCache(): void {
  faceCache.clear();
}
