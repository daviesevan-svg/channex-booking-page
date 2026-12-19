import { useOutletContext, useRouteLoaderData } from "react-router";

import { DEFAULT_LANG } from "./content";

/** Light property context for the guest pages, sourced from admin settings. */
export interface PropertyContext {
  address?: string;
  phone?: string;
  photos?: { url: string }[];
}

export interface PropertyOutletContext {
  property: PropertyContext;
  currency: string;
  hotelName: string;
  lang: string;
}

// Fallback for standalone pages that reuse the shared guest components
// (GuestSelector/CalendarPopover) without a property Outlet context — e.g. the
// collection landing. Reading a missing outlet context should degrade, not crash.
const NO_CONTEXT: PropertyOutletContext = {
  property: {},
  currency: "GBP",
  hotelName: "",
  lang: DEFAULT_LANG,
};

const fallbacks = new Map<string, PropertyOutletContext>();

/** The property layout's context, or — on a page with no property above it —
 *  the fallback in the page's own language. That language is the root loader's,
 *  the same one whose dictionary root registered; without it the date picker
 *  and guest selector on the collection page were English in every language. */
export const useProperty = (): PropertyOutletContext => {
  const ctx = useOutletContext<PropertyOutletContext>();
  const rootLang = (useRouteLoaderData("root") as { lang?: string } | undefined)?.lang;
  if (ctx) return ctx;
  if (!rootLang || rootLang === NO_CONTEXT.lang) return NO_CONTEXT;
  let fb = fallbacks.get(rootLang);
  if (!fb) fallbacks.set(rootLang, (fb = { ...NO_CONTEXT, lang: rootLang }));
  return fb;
};
