// Guest-page maps: MapLibre GL drawing OpenFreeMap's "Bright" vector style.
//
// Why not Google Maps: a Google browser key is locked to a list of allowed
// websites, and every partner booking host (book.<partner>.com) and custom
// domain had to be added to it by hand — miss one and that host's maps show
// Google's "Something went wrong" box. OpenFreeMap needs no key and no domain
// list, and has no per-load bill.
//
// The library (~1 MB, 274 KB gzipped) is a dynamic import: the collection page
// fetches it after hydration, the location section only on "Show map".

import type * as MapLibre from "maplibre-gl";

/** OpenFreeMap's hosted "Bright" style (OpenStreetMap data, no key). Its tiles,
 *  sprites and glyphs all come from this one host — CSP connect-src allows it. */
export const MAP_STYLE_URL = "https://tiles.openfreemap.org/styles/bright";

let libPromise: Promise<typeof MapLibre> | null = null;

/** Load MapLibre (and its stylesheet) once per page. Browser only. */
export function loadMapLibre(): Promise<typeof MapLibre> {
  // import.meta.env.SSR is a build-time constant, so this also keeps MapLibre out
  // of the Worker bundle.
  if (import.meta.env.SSR) return Promise.reject(new Error("no window"));
  if (!libPromise) {
    libPromise = Promise.all([import("maplibre-gl"), import("maplibre-gl/dist/maplibre-gl.css")])
      .then(([mod]) => ((mod as unknown as { default?: typeof MapLibre }).default ?? mod) as typeof MapLibre)
      .catch((e) => {
        libPromise = null; // let a remount retry (e.g. a stale chunk after a deploy)
        throw e;
      });
  }
  return libPromise;
}

/**
 * Resolve once the map's style has arrived; reject if it hasn't within `ms`.
 * A blocked or unreachable tile host makes MapLibre emit `error` events and
 * nothing else, which would otherwise leave a blank box for ever.
 *
 * `style.load`, not `load`: `load` also waits for every visible tile and for a
 * rendered frame, so a slow phone or a page opened in a background tab would
 * time out and lose a map that was working.
 */
export function whenStyleLoaded(map: MapLibre.Map, ms = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("map style did not load")), ms);
    map.once("style.load", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Minimise the map credit to its (i) button five seconds after the map is drawn.
 * It must not START minimised: OpenStreetMap's attribution guidelines require it
 * to be seen without interaction, and allow collapsing after five seconds as long
 * as the button stays. (MapLibre itself already collapses it on a drag.)
 */
export function minimiseAttribution(map: MapLibre.Map): void {
  map.once("load", () => {
    setTimeout(() => {
      map
        .getContainer()
        .querySelector(".maplibregl-ctrl-attrib")
        ?.classList.remove("maplibregl-compact-show");
    }, 5000);
  });
}
