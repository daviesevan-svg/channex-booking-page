// The collection page's live map: MapLibre on OpenFreeMap tiles (see
// lib/maplibre-client.ts). Properties that would print over each other are
// grouped into numbered clusters or shrunk to dots — lib/map-declutter.ts
// decides, this draws it and keeps hover/active in sync with the list.
// Falls back to `fallback` if the library or the tiles can't load.

import { useEffect, useRef, useState } from "react";

import { declutter, separatesAtZoom, type Box, type MapItem, type MergeBox } from "~/lib/map-declutter";
import { loadMapLibre, MAP_STYLE_URL, minimiseAttribution, whenStyleLoaded } from "~/lib/maplibre-client";

type MapLibreModule = typeof import("maplibre-gl");
type MapLibreMap = import("maplibre-gl").Map;
type Marker = import("maplibre-gl").Marker;
type Popup = import("maplibre-gl").Popup;

export interface CollectionMapProperty {
  urlSeg: string;
  name: string;
  lat: number | null;
  lng: number | null;
  fromPrice: string | null;
}

const MAX_CLUSTER_ZOOM = 16;
const LABEL_CLASS =
  "block max-w-[190px] truncate rounded-full border-[1.5px] px-3 py-[7px] text-caption font-bold transition-transform";

type Drawn = {
  marker: Marker;
  ids: string[];
  cluster: boolean;
  labelled: boolean;
  /** Sideways nudge (px) that keeps a name opened from a dot inside the map. */
  shift: number;
};

const itemKey = (i: MapItem) => (i.kind === "cluster" ? `c:${i.ids.join(",")}` : `p:${i.id}`);

/** Paint a marker for its hover/active state — same look as the fallback map. */
function paint(d: Drawn, hoveredId: string | null, activeId: string | null) {
  const active = activeId != null && d.ids.includes(activeId);
  const on = active || (hoveredId != null && d.ids.includes(hoveredId));
  const root = d.marker.getElement();
  root.style.zIndex = active ? "14" : on ? "12" : d.cluster ? "4" : "3";
  const [face, dot] = Array.from(root.children) as HTMLElement[];
  // A dot opens into its full label while it is hovered or selected.
  const showFace = d.cluster || d.labelled || on;
  face.style.display = showFace ? "" : "none";
  if (dot) dot.style.display = showFace ? "none" : "";
  face.style.background = on ? "var(--accent)" : "#fffdfa";
  face.style.color = on ? "var(--on-accent, #fff)" : "var(--color-ink)";
  face.style.borderColor = on || d.cluster ? "var(--accent)" : "#e3d9c9";
  face.style.boxShadow = on ? "0 12px 26px -10px rgba(70,55,35,0.6)" : "0 4px 12px -6px rgba(70,55,35,0.4)";
  // The Marker owns the root's `transform` (it positions it), so scale the face.
  face.style.transform = `translateX(${d.shift}px) scale(${on ? 1.12 : 1})`;
}

function markerButton(label: string): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "cursor-pointer";
  el.title = label;
  el.setAttribute("aria-label", label);
  // MapLibre's stylesheet sets its own font on the map container.
  el.style.fontFamily = "var(--font-sans)";
  return el;
}

export function CollectionMap({
  properties,
  hoveredId,
  activeId,
  setHoveredId,
  onPinClick,
  fallback,
}: {
  properties: CollectionMapProperty[];
  hoveredId: string | null;
  activeId: string | null;
  setHoveredId: (id: string | null) => void;
  onPinClick: (id: string) => void;
  fallback: React.ReactNode;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const libRef = useRef<MapLibreModule | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const drawnRef = useRef<Map<string, Drawn>>(new Map());
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  // The map's listeners outlive a render, so they read the current values here.
  const live = useRef({ hoveredId, activeId, onPinClick, setHoveredId });
  live.current = { hoveredId, activeId, onPinClick, setHoveredId };

  const geo = properties.filter((p) => p.lat != null && p.lng != null);
  // Signature so markers rebuild when coordinates or prices change (date search).
  const sig = geo.map((p) => `${p.urlSeg}:${p.lat}:${p.lng}:${p.fromPrice ?? ""}`).join("|");

  // Build the map once the library is available.
  useEffect(() => {
    let cancelled = false;
    loadMapLibre()
      .then((maplibregl) => {
        if (cancelled || !elRef.current) return;
        libRef.current = maplibregl;
        const map = new maplibregl.Map({
          container: elRef.current,
          style: MAP_STYLE_URL,
          center: [0, 20],
          zoom: 1,
          attributionControl: { compact: true },
        });
        minimiseAttribution(map);
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
        mapRef.current = map;
        setReady(true);
        whenStyleLoaded(map).catch(() => {
          if (cancelled) return; // already removed by the cleanup below
          map.remove();
          mapRef.current = null;
          setFailed(true);
        });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, []);

  // Draw the markers, and re-group them whenever the view settles.
  useEffect(() => {
    const map = mapRef.current;
    const maplibregl = libRef.current;
    const measure = measureRef.current;
    if (!ready || !map || !maplibregl || !measure) return;

    const byId = new Map(geo.map((p) => [p.urlSeg, p]));
    const drawn = drawnRef.current;
    let popup: Popup | null = null;

    // A price must stay readable, so priced pins merge sooner instead of
    // shrinking to a dot; names are too long for that to be useful.
    const merge: MergeBox = geo.some((p) => p.fromPrice) ? { dx: 68, dy: 38 } : { dx: 40, dy: 40 };

    // Hidden copies of the labels, to know how much room each one needs.
    const probes = geo.map((p) => {
      const probe = document.createElement("span");
      probe.className = `${LABEL_CLASS} w-max`;
      probe.textContent = p.fromPrice ?? p.name;
      return probe;
    });
    measure.replaceChildren(...probes);

    const openList = (ids: string[], at: [number, number], viaKeyboard: boolean) => {
      popup?.remove();
      const list = document.createElement("div");
      list.className = "flex flex-col";
      list.style.fontFamily = "var(--font-sans)";
      for (const id of ids) {
        const p = byId.get(id)!;
        const row = document.createElement("button");
        row.type = "button";
        row.className =
          "flex cursor-pointer items-baseline justify-between gap-4 rounded-control px-2.5 py-2 text-left text-caption font-semibold hover:bg-surface-alt";
        row.style.color = "var(--color-ink)";
        const name = document.createElement("span");
        name.textContent = p.name;
        row.appendChild(name);
        if (p.fromPrice) {
          const price = document.createElement("span");
          price.className = "whitespace-nowrap font-bold";
          price.textContent = p.fromPrice;
          row.appendChild(price);
        }
        row.addEventListener("click", () => {
          popup?.remove();
          live.current.onPinClick(id);
        });
        list.appendChild(row);
      }
      popup = new maplibregl.Popup({
        offset: 20,
        closeButton: false,
        maxWidth: "280px",
        focusAfterOpen: viaKeyboard, // a mouse click shouldn't draw a focus ring
      })
        .setLngLat(at)
        .setDOMContent(list)
        .addTo(map);
      popup.getElement().style.zIndex = "20";
      const card = popup.getElement().querySelector<HTMLElement>(".maplibregl-popup-content");
      if (card) card.style.borderRadius = "12px";
    };

    const openCluster = (ids: string[], at: [number, number], viaKeyboard: boolean) => {
      const points = ids.map((id) => byId.get(id)!).map((p) => ({ lng: p.lng as number, lat: p.lat as number }));
      const bounds = new maplibregl.LngLatBounds();
      points.forEach((p) => bounds.extend([p.lng, p.lat]));
      if (separatesAtZoom(points, MAX_CLUSTER_ZOOM, merge)) {
        map.fitBounds(bounds, { padding: 80, maxZoom: MAX_CLUSTER_ZOOM });
      } else {
        openList(ids, at, viaKeyboard); // same address: no zoom level tells them apart
      }
    };

    const create = (item: MapItem): Drawn => {
      const cluster = item.kind === "cluster";
      const ids = cluster ? item.ids : [item.id];
      const at: [number, number] = cluster
        ? map.unproject([item.x, item.y]).toArray()
        : [byId.get(item.id)!.lng as number, byId.get(item.id)!.lat as number];
      const el = markerButton(ids.map((id) => byId.get(id)!.name).join(", "));
      const face = document.createElement("span");
      if (cluster) {
        face.className =
          "flex h-9 w-9 items-center justify-center rounded-full border-2 text-caption font-bold transition-transform";
        face.textContent = String(ids.length);
        el.appendChild(face);
      } else {
        const p = byId.get(item.id)!;
        face.className = LABEL_CLASS;
        face.textContent = p.fromPrice ?? p.name;
        const dot = document.createElement("span");
        // The padding makes the small dot an easier target to tap.
        dot.className = "block p-2";
        const core = document.createElement("span");
        core.className = "block h-3.5 w-3.5 rounded-full border-2";
        core.style.cssText = "background:var(--accent);border-color:#fffdfa;box-shadow:0 1px 5px rgba(70,55,35,0.55)";
        dot.appendChild(core);
        el.appendChild(face);
        el.appendChild(dot);
      }
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (cluster) openCluster(ids, at, e.detail === 0);
        else live.current.onPinClick(ids[0]);
      });
      if (!cluster) {
        el.addEventListener("mouseenter", () => live.current.setHoveredId(ids[0]));
        el.addEventListener("mouseleave", () => live.current.setHoveredId(null));
      }
      const marker = new maplibregl.Marker({ element: el }).setLngLat(at).addTo(map);
      return { marker, ids, cluster, labelled: false, shift: 0 };
    };

    const layout = () => {
      const { clientWidth: width, clientHeight: height } = map.getContainer();
      const blocked: Box[] = [
        { left: 0, top: 0, right: 180, bottom: 58 }, // the "stays in view" chip
        { left: width - 54, top: height - 120, right: width, bottom: height }, // zoom and credit buttons
      ];
      const pins = geo.map((p, i) => {
        const { x, y } = map.project([p.lng as number, p.lat as number]);
        return { id: p.urlSeg, x, y, labelW: probes[i].offsetWidth, labelH: probes[i].offsetHeight };
      });
      const widths = new Map(pins.map((p) => [p.id, p.labelW]));
      const items = declutter(pins, merge, { width, height }, blocked);
      const keys = new Set(items.map(itemKey));
      drawn.forEach((d, key) => {
        if (keys.has(key)) return;
        d.marker.remove();
        drawn.delete(key);
      });
      for (const item of items) {
        const key = itemKey(item);
        let d = drawn.get(key);
        if (!d) drawn.set(key, (d = create(item)));
        d.labelled = item.kind === "pin" && item.labelled;
        if (item.kind === "pin") {
          const half = (widths.get(item.id)! * 1.12) / 2 + 6;
          d.shift = Math.max(0, half - item.x) - Math.max(0, item.x + half - width);
        }
        paint(d, live.current.hoveredId, live.current.activeId);
      }
    };

    const closePopup = () => popup?.remove();
    map.on("moveend", layout);
    map.on("zoomstart", closePopup);

    const bounds = new maplibregl.LngLatBounds();
    geo.forEach((p) => bounds.extend([p.lng as number, p.lat as number]));
    if (geo.length === 1) {
      map.jumpTo({ center: bounds.getCenter(), zoom: 14 });
    } else if (geo.length > 1) {
      map.fitBounds(bounds, { padding: 64, animate: false, maxZoom: 15 });
    }
    layout();
    // Labels are measured in the page's web font, which may still be loading.
    let stale = false;
    document.fonts?.ready.then(() => {
      if (!stale) layout();
    });

    return () => {
      stale = true;
      map.off("moveend", layout);
      map.off("zoomstart", closePopup);
      closePopup();
      drawn.forEach((d) => d.marker.remove());
      drawn.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, sig]);

  // Reflect hover/active on the markers.
  useEffect(() => {
    drawnRef.current.forEach((d) => paint(d, hoveredId, activeId));
  }, [hoveredId, activeId]);

  if (failed) return <>{fallback}</>;
  // Two divs on purpose: MapLibre's (unlayered) stylesheet sets position:relative
  // on its container, which beats Tailwind's `absolute` and collapses it to 0px.
  // `isolate` keeps the pins' z-indexes from climbing over the calendar.
  return (
    <div className="absolute inset-0 isolate" style={{ background: "#e7e3d7" }}>
      <div ref={measureRef} aria-hidden className="pointer-events-none invisible absolute left-0 top-0 h-0 overflow-hidden" />
      <div ref={elRef} className="h-full w-full" />
    </div>
  );
}
