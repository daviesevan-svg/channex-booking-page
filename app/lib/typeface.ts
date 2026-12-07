// The typeface a guest page shows: the curated pair, with a chosen Google
// family's stack replacing its heading and/or body face.
//
// Deliberately free of the Google Fonts catalogue: this runs in guest
// components, and the catalogue (~47 kB) must never ship to a guest's browser.
// The server resolves names to stacks (googleFontStack) and hands over strings.

export function resolveTypeface(
  pair: { id: string; heading: string; body: string },
  custom: { heading?: string | null; body?: string | null },
): { heading: string; body: string; vars: Record<string, string> } {
  const heading = custom.heading || pair.heading;
  const body = custom.body || pair.body;
  const touched = pair.id !== "default" || !!custom.heading || !!custom.body;
  // Nothing for the untouched default: root.tsx already set those faces up.
  return { heading, body, vars: touched ? { "--font-serif": heading, "--font-sans": body } : {} };
}
