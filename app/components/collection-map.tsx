// The collection page's live map: MapLibre on OpenFreeMap tiles (see
// lib/maplibre-client.ts). Properties that would print over each other are
// grouped into numbered clusters or shrunk to dots — lib/map-declutter.ts
// decides, this draws it and keeps hover/active in sync with the list. Once
// dates are set, clusters carry their lowest price and count only what can be
// booked; sold-out properties are small grey dots.
// Falls back to `fallback` if the library or the tiles can't load.

import { useEffect, useRef, useState } from "react";

import { declutter, edgeShift, separatesAtZoom, type Box, type MapItem, type MergeBox } from "~/lib/map-declutter";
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
  /** `fromPrice` in whole units, short enough for a pin. */
  mapPrice: string | null;
  fromPriceNum: number | null;
  currency: string;
  soldOut: boolean;
}

const MAX_CLUSTER_ZOOM = 16;
const LABEL_CLASS =
  "block max-w-[190px] truncate rounded-full border-[1.5px] px-3 py-[7px] text-caption font-bold transition-transform";

type Drawn = {
  marker: Marker;
  ids: string[];
  cluster: boolean;
  soldOut: boolean;
  labelled: boolean;
  /** Sideways nudge (px) that keeps the label inside the map. */
  shift: number;
};

const itemKey = (i: MapItem) => (i.kind === "cluster" ? `c:${i.ids.join(",")}` : `p:${i.id}`);

/** Paint a marker for its hover/active state — same look as the fallback map. */
function paint(d: Drawn, hoveredId: string | null, activeId: string | null) {
  const active = activeId != null && d.ids.includes(activeId);
  const on = active || (hoveredId != null && d.ids.includes(hoveredId));
  const root = d.marker.getElement();
  root.style.zIndex = active ? "14" : on ? "12" : d.soldOut ? "2" : d.cluster ? "4" : "3";
  // The label, and what stands in for it when there is no room: a dot, or a
  // bubble with just the count.
  const [label, compact] = Array.from(root.children) as HTMLElement[];
  // A dot opens into its full label while it is hovered or selected.
  const showLabel = d.labelled || (on && !d.cluster);
  label.style.display = showLabel ? "" : "none";
  compact.style.display = showLabel ? "none" : "";
  const face = d.cluster && !showLabel ? compact : label;
  const onColor = d.soldOut ? "var(--color-secondary)" : "var(--accent)";
  face.style.background = on ? onColor : "#fffdfa";
  face.style.color = on ? "var(--on-accent, #fff)" : "var(--color-ink)";
  face.style.borderColor = on ? onColor : d.cluster ? "var(--accent)" : "#e3d9c9";
  face.style.boxShadow = on ? "0 12px 26px -10px rgba(70,55,35,0.6)" : "0 4px 12px -6px rgba(70,55,35,0.4)";
  // The Marker owns the root's `transform` (it positions it), so scale the face.
  face.style.transform = `translateX(${showLabel ? d.shift : 0}px) scale(${on ? 1.12 : 1})`;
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
  fromLabel,
  soldOutLabel,
  fallback,
}: {
  properties: CollectionMapProperty[];
  hoveredId: string | null;
  activeId: string | null;
  setHoveredId: (id: string | null) => void;
  onPinClick: (id: string) => void;
  /** Translated "from", as in "from €95". */
  fromLabel: string;
  /** Translated "Sold out for these dates". */
  soldOutLabel: string;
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
  const sig = geo.map((p) => `${p.urlSeg}:${p.lat}:${p.lng}:${p.fromPrice ?? ""}:${p.soldOut}`).join("|");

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

    const open = geo.filter((p) => !p.soldOut);
    const soldOut = geo.filter((p) => p.soldOut);
    const priced = open.some((p) => p.mapPrice);

    /** The cheapest member, or null when prices can't be compared: a collection
     *  may mix currencies. */
    const cheapest = (ids: string[]): CollectionMapProperty | null => {
      const members = ids.map((id) => byId.get(id)!).filter((p) => p.mapPrice && p.fromPriceNum != null);
      if (!members.length || members.some((p) => p.currency !== members[0].currency)) return null;
      return members.reduce((a, b) => (b.fromPriceNum! < a.fromPriceNum! ? b : a));
    };

    const pinLabel = (p: CollectionMapProperty) => {
      const el = document.createElement("span");
      el.className = LABEL_CLASS;
      el.textContent = p.mapPrice ?? p.name;
      return el;
    };
    /** "(6) from €95" */
    const clusterLabel = (count: number, price: string) => {
      const el = document.createElement("span");
      el.className =
        "flex items-center gap-1.5 whitespace-nowrap rounded-full border-[1.5px] py-1 pl-1 pr-3 text-caption font-bold transition-transform";
      const badge = document.createElement("span");
      badge.className = "flex h-6 min-w-6 items-center justify-center rounded-full bg-accent px-1.5 text-on-accent";
      badge.textContent = String(count);
      const from = document.createElement("span");
      from.className = "font-medium";
      from.textContent = fromLabel;
      const amount = document.createElement("span");
      amount.textContent = price;
      el.appendChild(badge);
      el.appendChild(from);
      el.appendChild(amount);
      return el;
    };

    // Hidden copies of the labels, to know how much room each one needs. A
    // cluster's label only varies by its cheapest member, so one per property
    // covers every grouping (sized for a two-digit count).
    const probe = (el: HTMLElement) => {
      el.classList.add("w-max");
      return measure.appendChild(el);
    };
    measure.replaceChildren();
    const pinProbes = new Map(geo.map((p) => [p.urlSeg, probe(pinLabel(p))]));
    const clusterProbes = new Map(
      open.filter((p) => p.mapPrice).map((p) => [p.urlSeg, probe(clusterLabel(10, p.mapPrice!))]),
    );
    const nameMerge: MergeBox = { dx: 40, dy: 40 };
    const clusterSize = (ids: string[]) => {
      const p = cheapest(ids);
      const el = p && clusterProbes.get(p.urlSeg);
      return el ? { w: el.offsetWidth, h: el.offsetHeight } : { w: 36, h: 36 };
    };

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
      // Priced pins need their labels apart, not just their centres.
      const apart = priced
        ? { dx: Math.max(...ids.map((id) => pinProbes.get(id)!.offsetWidth)) + 6, dy: 42 }
        : nameMerge;
      if (separatesAtZoom(points, MAX_CLUSTER_ZOOM, apart)) {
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
      const names = ids.map((id) => byId.get(id)!.name).join(", ");
      const isSoldOut = !cluster && byId.get(ids[0])!.soldOut;
      const el = markerButton(isSoldOut ? `${names} · ${soldOutLabel}` : names);
      if (cluster) {
        const best = cheapest(ids);
        const bubble = document.createElement("span");
        bubble.className =
          "flex h-9 w-9 items-center justify-center rounded-full border-2 text-caption font-bold transition-transform";
        bubble.textContent = String(ids.length);
        el.appendChild(best ? clusterLabel(ids.length, best.mapPrice!) : bubble.cloneNode(true));
        el.appendChild(bubble);
      } else {
        const dot = document.createElement("span");
        // The padding makes the small dot an easier target to tap.
        dot.className = "block p-2";
        const core = document.createElement("span");
        core.className = `block rounded-full border-2 ${isSoldOut ? "h-3 w-3" : "h-3.5 w-3.5"}`;
        core.style.cssText = `background:${isSoldOut ? "#9a9388" : "var(--accent)"};border-color:#fffdfa;box-shadow:0 1px 5px rgba(70,55,35,0.55)`;
        dot.appendChild(core);
        el.appendChild(pinLabel(byId.get(ids[0])!));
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
      return { marker, ids, cluster, soldOut: isSoldOut, labelled: false, shift: 0 };
    };

    const layout = () => {
      const { clientWidth: width, clientHeight: height } = map.getContainer();
      const blocked: Box[] = [
        { left: 0, top: 0, right: 180, bottom: 58 }, // the "stays in view" chip
        { left: width - 54, top: height - 120, right: width, bottom: height }, // zoom and credit buttons
      ];
      const place = (p: CollectionMapProperty) => {
        const { x, y } = map.project([p.lng as number, p.lat as number]);
        const el = pinProbes.get(p.urlSeg)!;
        return { id: p.urlSeg, x, y, labelW: el.offsetWidth, labelH: el.offsetHeight };
      };
      const items: MapItem[] = [
        ...declutter(open.map(place), {
          view: { width, height },
          blocked,
          merge: priced ? clusterSize : nameMerge,
        }),
        // Never grouped, so a bubble counts only what can be booked.
        ...soldOut.map(place).map(
          (p): MapItem => ({ kind: "pin", id: p.id, x: p.x, y: p.y, labelled: false, shift: edgeShift(p.x, p.labelW, width) }),
        ),
      ];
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
        d.labelled = item.labelled;
        d.shift = item.shift;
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
