import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Any Google font, self-hosted. Pins: the catalogue is the only allowlist; the
// mirror accepts only fonts.gstatic.com woff2 files and records a family in KV
// only after every file is in R2; the brand API is loud (422 unknown, 502 when
// the copy fails) and never stores a family it couldn't copy.

const store = new Map<string, string>();
const kv = {
  get: async (k: string) => store.get(k) ?? null,
  put: async (k: string, v: string) => void store.set(k, v),
  delete: async (k: string) => void store.delete(k),
};
const r2 = new Map<string, { bytes: Uint8Array; type?: string }>();
const bucket = {
  put: async (k: string, bytes: Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) =>
    void r2.set(k, { bytes, type: opts?.httpMetadata?.contentType }),
};

const sqlite = new DatabaseSync(":memory:");
type Stmt = { sql: string; args: unknown[]; bind: (...a: unknown[]) => Stmt; all: () => Promise<unknown>; first: () => Promise<unknown>; run: () => Promise<unknown> };
const exec = (s: Stmt) => {
  const p = sqlite.prepare(s.sql);
  if (/^\s*(select|with)/i.test(s.sql)) return { results: p.all(...(s.args as never[])) };
  p.run(...(s.args as never[]));
  return { results: [] };
};
const makeStmt = (sql: string): Stmt => ({
  sql,
  args: [],
  bind(...a: unknown[]) {
    this.args = a;
    return this;
  },
  all: async function () {
    return exec(this as unknown as Stmt);
  },
  first: async function () {
    const r = exec(this as unknown as Stmt) as { results: unknown[] };
    return r.results[0] ?? null;
  },
  run: async function () {
    return exec(this as unknown as Stmt);
  },
});
const fakeD1 = { prepare: (sql: string) => makeStmt(sql), batch: async (stmts: Stmt[]) => stmts.map(exec) };

vi.mock("cloudflare:workers", () => ({
  env: { CONFIG_KV: kv, DB: fakeD1, IMAGES: bucket },
  waitUntil: () => {},
}));

const { findGoogleFont, googleFontId, googleCss2Url, planMirror, googleFontStack } = await import("./google-fonts");
const { resolveTypeface } = await import("./typeface");
const { ensureGoogleFont, googleFontFaces, __resetGoogleFontCache } = await import("./google-fonts.server");

const BARLOW_CSS = `/* latin-ext */
@font-face {
  font-family: 'Barlow';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/barlow/v12/7cHpv4kjgoGqM7E_A8s52Hs.woff2) format('woff2');
  unicode-range: U+0100-02BA;
}
/* latin */
@font-face {
  font-family: 'Barlow';
  font-style: normal;
  font-weight: 700;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/barlow/v12/7cHqv4kjgoGqM7E3t-4s51os.woff2) format('woff2');
  unicode-range: U+0000-00FF;
}`;

/** A fetch that serves Google's css2 and font files, optionally failing one URL. */
function stubGoogle(opts: { css?: string; failUrl?: string } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = String(input);
    calls.push(url);
    if (url === opts.failUrl) return new Response("nope", { status: 503 });
    if (url.startsWith("https://fonts.googleapis.com/css2")) return new Response(opts.css ?? BARLOW_CSS);
    if (url.startsWith("https://fonts.gstatic.com/")) return new Response(new Uint8Array([1, 2, 3]));
    return new Response("unexpected", { status: 404 });
  });
  return calls;
}

beforeEach(() => {
  for (const k of [...store.keys()]) if (k.startsWith("gfont:")) store.delete(k);
  r2.clear();
  __resetGoogleFontCache();
});
afterEach(() => vi.unstubAllGlobals());

describe("catalogue", () => {
  it("finds a family whatever the case or spacing, and returns its canonical name", () => {
    expect(findGoogleFont("barlow ")?.family).toBe("Barlow");
    expect(findGoogleFont("BARLOW   semi condensed")?.family).toBe("Barlow Semi Condensed");
    expect(findGoogleFont("Barlow")?.weights).toEqual(["400", "500", "600", "700"]);
    expect(findGoogleFont("Barlow")?.category).toBe("sans");
  });

  it("knows nothing that isn't a Google font", () => {
    expect(findGoogleFont("Comic Sans MS")).toBeUndefined();
    expect(findGoogleFont("")).toBeUndefined();
    expect(findGoogleFont(42)).toBeUndefined();
  });

  it("builds the css2 URL and a path-safe id", () => {
    const f = findGoogleFont("Barlow Semi Condensed")!;
    expect(googleFontId(f.family)).toBe("barlow-semi-condensed");
    expect(googleCss2Url(f)).toBe(
      "https://fonts.googleapis.com/css2?family=Barlow+Semi+Condensed:wght@400;500;600;700&display=swap",
    );
  });
});

describe("planMirror", () => {
  const barlow = () => findGoogleFont("Barlow")!;

  it("points every file at our origin under gfonts/<id>/", () => {
    const plan = planMirror(barlow(), BARLOW_CSS);
    expect(plan.files).toEqual([
      { url: "https://fonts.gstatic.com/s/barlow/v12/7cHpv4kjgoGqM7E_A8s52Hs.woff2", key: "gfonts/barlow/v12-7cHpv4kjgoGqM7E_A8s52Hs.woff2" },
      { url: "https://fonts.gstatic.com/s/barlow/v12/7cHqv4kjgoGqM7E3t-4s51os.woff2", key: "gfonts/barlow/v12-7cHqv4kjgoGqM7E3t-4s51os.woff2" },
    ]);
    expect(plan.css).not.toContain("gstatic");
    expect(plan.css).toContain("url(/images/gfonts/barlow/v12-7cHpv4kjgoGqM7E_A8s52Hs.woff2)");
    expect(plan.css).not.toContain("/*"); // comments stripped: this is inlined into <head>
  });

  it("refuses a file from anywhere but fonts.gstatic.com", () => {
    expect(() => planMirror(barlow(), BARLOW_CSS.replace("https://fonts.gstatic.com/s/barlow/v12/7cHp", "https://evil.example/x/7cHp"))).toThrow(
      /Unexpected font source/,
    );
  });

  it("refuses rules that could close the <style> element", () => {
    expect(() => planMirror(barlow(), `${BARLOW_CSS}</style><script>`)).toThrow(/Unexpected font rules/);
  });

  it("refuses a response with no faces", () => {
    expect(() => planMirror(barlow(), "")).toThrow(/No font faces/);
  });
});

describe("resolveTypeface", () => {
  const pair = { id: "default", heading: '"Newsreader", serif', body: '"Hanken Grotesk", sans-serif' };

  it("leaves the untouched default alone", () => {
    expect(resolveTypeface(pair, {}).vars).toEqual({});
  });

  it("replaces just the half that was chosen", () => {
    const barlow = findGoogleFont("Barlow")!;
    const t = resolveTypeface(pair, { body: googleFontStack(barlow) });
    expect(t.vars).toEqual({ "--font-serif": pair.heading, "--font-sans": googleFontStack(barlow) });
    expect(googleFontStack(barlow)).toBe('"Barlow", system-ui, sans-serif');
  });
});

describe("ensureGoogleFont", () => {
  it("copies every file to R2, then records the family, then serves its rules", async () => {
    const calls = stubGoogle();
    const font = await ensureGoogleFont("barlow");
    expect(font.family).toBe("Barlow");
    expect([...r2.keys()].sort()).toEqual([
      "gfonts/barlow/v12-7cHpv4kjgoGqM7E_A8s52Hs.woff2",
      "gfonts/barlow/v12-7cHqv4kjgoGqM7E3t-4s51os.woff2",
    ]);
    expect(r2.get("gfonts/barlow/v12-7cHpv4kjgoGqM7E_A8s52Hs.woff2")?.type).toBe("font/woff2");
    expect(JSON.parse(store.get("gfont:v1:barlow")!).files).toBe(2);
    expect(calls).toHaveLength(3);

    __resetGoogleFontCache(); // a fresh isolate reads it back from KV
    expect(await googleFontFaces([font])).toContain("url(/images/gfonts/barlow/");
  });

  it("does nothing the second time, even in another isolate", async () => {
    stubGoogle();
    await ensureGoogleFont("Barlow");
    __resetGoogleFontCache();
    const calls = stubGoogle();
    await ensureGoogleFont("Barlow");
    expect(calls).toHaveLength(0);
  });

  it("records nothing when a file fails, so a retry starts clean", async () => {
    stubGoogle({ failUrl: "https://fonts.gstatic.com/s/barlow/v12/7cHqv4kjgoGqM7E3t-4s51os.woff2" });
    await expect(ensureGoogleFont("Barlow")).rejects.toThrow(/Barlow/);
    expect(store.has("gfont:v1:barlow")).toBe(false);
    expect(await googleFontFaces([findGoogleFont("Barlow")])).toBe("");
  });

  it("never fetches for a name outside the catalogue", async () => {
    const calls = stubGoogle();
    await expect(ensureGoogleFont("Comic Sans MS")).rejects.toThrow(/isn't a Google Fonts family/);
    expect(calls).toHaveLength(0);
  });
});

describe("brand API: font_heading / font_body", () => {
  const req = (key: string, method: string, body?: unknown) =>
    new Request("http://localhost/v1/manage/brand", {
      method,
      headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function key() {
    store.set("properties", JSON.stringify([{ id: "p1", name: "Casa Test" }]));
    store.set("settings:p1", JSON.stringify({ currency: "EUR" }));
    const { issueApiKey } = await import("./api-auth.server");
    return (await issueApiKey("p1", { label: "f", mode: "live", scope: "manage" })).raw;
  }

  it("422s a name that isn't a Google font, and writes nothing", async () => {
    const ak = await key();
    const brand = await import("../routes/api.v1.manage.brand");
    const res = (await brand.action({ request: req(ak, "PATCH", { font_heading: "Comic Sans MS" }) } as never)) as Response;
    expect(res.status).toBe(422);
    expect(JSON.parse(store.get("settings:p1")!).fontHeading).toBeUndefined();
  });

  it("copies the family, stores its canonical name, and shows it on GET", async () => {
    stubGoogle();
    const ak = await key();
    const brand = await import("../routes/api.v1.manage.brand");
    const res = (await brand.action({ request: req(ak, "PATCH", { font_body: "barlow" }) } as never)) as Response;
    expect(res.status).toBe(200);
    expect(JSON.parse(store.get("settings:p1")!).fontBody).toBe("Barlow");
    expect(store.has("gfont:v1:barlow")).toBe(true);
    const shown = (await (await brand.loader({ request: req(ak, "GET") } as never) as Response).json()) as { data: Record<string, unknown> };
    expect(shown.data.font_body).toBe("Barlow");
    expect(shown.data.font_heading).toBeNull();

    await brand.action({ request: req(ak, "PATCH", { font_body: null }) } as never);
    expect(JSON.parse(store.get("settings:p1")!).fontBody).toBeUndefined();
  });

  it("502s when the family can't be copied, and stores nothing", async () => {
    stubGoogle({ failUrl: "https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700&display=swap" });
    const ak = await key();
    const brand = await import("../routes/api.v1.manage.brand");
    const res = (await brand.action({ request: req(ak, "PATCH", { font_heading: "Barlow" }) } as never)) as Response;
    expect(res.status).toBe(502);
    expect(JSON.parse(store.get("settings:p1")!).fontHeading).toBeUndefined();
  });
});
