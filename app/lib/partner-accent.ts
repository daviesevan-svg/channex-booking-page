// A white-label partner's brand colour, applied to the ADMIN chrome (their
// login page and the admin shell their users work in).
//
// The admin's filled buttons hard-code white text (`text-white`) in dozens of
// places, so unlike the guest pages we don't get to pick the foreground: the
// colour itself has to carry white. Asking accentColors() for a colour that
// reads on a WHITE page is exactly that constraint — contrast is symmetric, so
// "accent as text on white ≥ 4.5:1" is the same number as "white text on the
// accent ≥ 4.5:1". The admin's cream page is passed too, because the accent is
// also link/focus colour there. A brand red like #b82028 already clears both
// and is returned untouched; a light brand colour is darkened just enough.

import { accentColors } from "./accessible-accent";

/** The admin's page background (app.css `--page`). */
const ADMIN_PAGE = "#f7f2ec";

/** Inline CSS variables that repaint `bg-accent` & co. in the partner's colour,
 *  or undefined (= the platform accent) when no colour is set. The soft tints
 *  are re-declared because app.css derives them from `var(--accent)` at :root,
 *  where they are computed once — overriding `--accent` lower down would not
 *  reach them. */
export function partnerAccentVars(accent: string | undefined): Record<string, string> | undefined {
  if (!accent || !/^#[0-9a-f]{6}$/i.test(accent)) return undefined;
  const { accent: a, deep } = accentColors(accent, "#ffffff", ADMIN_PAGE);
  return {
    "--accent": a,
    "--accent-deep": deep,
    "--accent-soft": `color-mix(in oklab, ${a} 8%, #ffffff)`,
    "--accent-soft-strong": `color-mix(in oklab, ${a} 20%, #ffffff)`,
  };
}
