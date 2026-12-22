// Location section with a click-to-load map.
//
// The live map is MapLibre on OpenFreeMap tiles (no key, no bill — see
// lib/maplibre-client.ts). It still waits for a click: the library is 274 KB
// gzipped and most guests only want the address and the directions link, so a GENERIC
// drawn map stands in until someone asks for the real one.

import { useState } from "react";

import { RichText } from "~/components/rich-text";
import { SectionH2 } from "~/components/sections";
import { loadMapLibre, MAP_STYLE_URL, minimiseAttribution, whenStyleLoaded } from "~/lib/maplibre-client";
import type { Translator } from "~/lib/i18n";
import { useSlots } from "~/components/site-style";
import { cx } from "~/lib/site-style";

/** A plausible street map, drawn rather than fetched. Deliberately not the
 *  property's real surroundings — it's a placeholder for a button, and every
 *  way of showing the true location before the click costs money. */
function MapPlaceholder() {
  return (
    <svg
      viewBox="0 0 800 340"
      preserveAspectRatio="xMidYMid slice"
      className="h-full w-full"
      aria-hidden
    >
      <rect width="800" height="340" fill="#eceae6" />
      {/* blocks */}
      <g fill="#e3e0da">
        <rect x="40" y="30" width="150" height="90" rx="4" />
        <rect x="40" y="150" width="110" height="70" rx="4" />
        <rect x="40" y="248" width="170" height="70" rx="4" />
        <rect x="330" y="34" width="130" height="80" rx="4" />
        <rect x="345" y="150" width="120" height="60" rx="4" />
        <rect x="300" y="250" width="140" height="70" rx="4" />
        <rect x="560" y="40" width="120" height="100" rx="4" />
        <rect x="600" y="180" width="150" height="60" rx="4" />
        <rect x="540" y="262" width="120" height="56" rx="4" />
      </g>
      {/* a park, for a bit of life */}
      <path d="M232 158 h72 v58 h-72 z" fill="#dbe3d6" />
      {/* roads */}
      <g stroke="#fbfaf8" fill="none" strokeLinecap="round">
        <path d="M-20 136 H820" strokeWidth="22" />
        <path d="M-20 236 H820" strokeWidth="16" />
        <path d="M215 -20 V360" strokeWidth="20" />
        <path d="M500 -20 V360" strokeWidth="14" />
        <path d="M690 -20 L560 360" strokeWidth="13" />
        <path d="M-20 40 L300 -10" strokeWidth="10" />
      </g>
      {/* roundabouts */}
      <g fill="none" stroke="#fbfaf8" strokeWidth="14">
        <circle cx="215" cy="136" r="26" />
        <circle cx="500" cy="236" r="19" />
      </g>
      <g fill="#eceae6">
        <circle cx="215" cy="136" r="14" />
        <circle cx="500" cy="236" r="9" />
      </g>
    </svg>
  );
}

export function MapSection({
  heading,
  directions,
  address,
  lat,
  lng,
  zoom,
  hotelName,
  tr,
}: {
  heading: string;
  directions?: string;
  address?: string;
  lat: number;
  lng: number;
  zoom: number;
  hotelName: string;
  tr: Translator;
}) {
  const [show, setShow] = useState(false);
  const [failed, setFailed] = useState(false);
  const s = useSlots();

  const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;

  return (
    <div className={cx(s.gap)}>
      <SectionH2 gap="mb-2">{heading}</SectionH2>
      {(address || directions) && (
        <div
          className={cx(
            "mb-5 max-w-[620px] text-body-lg leading-[1.6] text-muted",
            s.headingAlign && "mx-auto",
          )}
        >
          {address && <p className="whitespace-pre-line">{address}</p>}
          {directions && (
            <div className="mt-2">
              <RichText text={directions} />
            </div>
          )}
        </div>
      )}

      <div
        className={cx(
          "relative h-[340px] overflow-hidden",
          s.mediaLarge,
          "border border-line bg-surface-alt",
        )}
      >
        {show && !failed ? (
          <LiveMap
            lat={lat}
            lng={lng}
            zoom={zoom}
            hotelName={hotelName}
            onFail={() => setFailed(true)}
          />
        ) : (
          <>
            <MapPlaceholder />
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5">
              {!failed && (
                <button
                  type="button"
                  onClick={() => setShow(true)}
                  className="cursor-pointer rounded-control bg-accent px-6 py-3 text-body-lg font-semibold text-on-accent shadow-sm hover:bg-accent-deep"
                >
                  {tr.t("showMap")}
                </button>
              )}
              {failed && (
                <span className="rounded-control bg-surface px-4 py-2 text-caption font-medium text-secondary">
                  {tr.t("mapUnavailable")}
                </span>
              )}
            </div>
          </>
        )}
      </div>

      {/* Outside the branch on purpose: the one link that always works has to
          survive both an open map and one whose tiles failed to load. */}
      <a
        href={directionsUrl}
        target="_blank"
        rel="noreferrer noopener"
        className="mt-3 inline-block text-body font-semibold text-accent hover:underline"
      >
        {tr.t("getDirections")} ↗
      </a>
    </div>
  );
}

function LiveMap({
  lat,
  lng,
  zoom,
  hotelName,
  onFail,
}: {
  lat: number;
  lng: number;
  zoom: number;
  hotelName: string;
  onFail: () => void;
}) {
  // A callback ref, not useEffect+useRef: the div is only mounted once the
  // guest clicks, and this way the map is built the moment it exists.
  const attach = (el: HTMLDivElement | null) => {
    if (!el || el.dataset.mapReady === "1") return;
    el.dataset.mapReady = "1";
    const fail = () => {
      delete el.dataset.mapReady;
      onFail();
    };
    loadMapLibre()
      .then((maplibregl) => {
        const map = new maplibregl.Map({
          container: el,
          style: MAP_STYLE_URL,
          center: [lng, lat],
          zoom,
          // Two fingers / ctrl+scroll to move, so the page still scrolls past it.
          cooperativeGestures: true,
          attributionControl: { compact: true },
        });
        minimiseAttribution(map);
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
        const accent = getComputedStyle(el).getPropertyValue("--accent").trim() || "#b45309";
        new maplibregl.Marker({ color: accent })
          .setLngLat([lng, lat])
          .addTo(map)
          .getElement()
          .setAttribute("title", hotelName);
        whenStyleLoaded(map).catch(() => {
          map.remove();
          fail();
        });
      })
      .catch(fail);
  };
  return <div ref={attach} className="h-full w-full" />;
}
