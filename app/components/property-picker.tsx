// The card grid on the shared domain's front door.
//
// Presentation only — its data comes from loadPicker() in picker.server.ts. Split
// out of routes/home.tsx because "/" now dispatches on the hostname (picker here,
// a hotel's own home page on their custom domain), so whichever module owns that
// route needs to be able to render this without owning it.

import { Link } from "react-router";

import { imageProps, IMAGE_SIZES } from "~/lib/image-srcset";
import type { PickerCard } from "~/lib/picker.server";

const HATCH =
  "repeating-linear-gradient(135deg,#efe7da,#efe7da 11px,#e7ddcc 11px,#e7ddcc 22px)";

function Diamond({ size = 13 }: { size?: number }) {
  return (
    <span
      className="inline-block flex-none rounded-mark bg-accent"
      style={{ width: size, height: size, transform: "rotate(45deg)" }}
    />
  );
}

export function PropertyPicker({
  items,
  subtitle,
  brandName,
  brandLogo,
  brandLogoHasName,
}: {
  items: PickerCard[];
  subtitle: string;
  brandName?: string;
  brandLogo?: string;
  brandLogoHasName?: boolean;
}) {
  // A white-label partner's guest host fronts their brand, never ours.
  const brand = brandName ?? "Roompanda";
  // A wordmark logo already says the name; repeating it as text reads as a
  // stutter. The name stays in the DOM for screen readers either way.
  const logoOnly = Boolean(brandLogo && brandLogoHasName);
  if (items.length === 0) {
    return (
      <main className="mx-auto max-w-2xl px-7 py-24 text-center">
        {brandLogo ? (
          <img src={brandLogo} alt="" className="mx-auto mb-6 h-10 max-w-[220px] object-contain" />
        ) : (
          <span
            className="mx-auto mb-6 inline-block h-3.5 w-3.5 rounded-mark bg-accent"
            style={{ transform: "rotate(45deg)" }}
          />
        )}
        <h1 className={logoOnly ? "sr-only" : "font-serif text-display-lg font-medium tracking-[-0.02em]"}>{brand}</h1>
        <p className="mt-4 text-secondary">
          Open <code className="rounded bg-chip px-1.5 py-0.5">/your-property-id</code> to book, or
          create a collection / mark a property “Public” in the admin to list it here.
        </p>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-page">
      <div className="mx-auto max-w-[1160px] px-[clamp(16px,4vw,32px)] py-[clamp(40px,7vw,80px)]">
        {/* hero */}
        <div className="mb-[clamp(28px,5vw,52px)] max-w-[640px]">
          <div className="mb-5 flex items-center gap-3">
            {brandLogo ? (
              <img src={brandLogo} alt="" className="h-8 max-w-[180px] object-contain" />
            ) : (
              <Diamond />
            )}
            <span className={logoOnly ? "sr-only" : "font-serif text-title-sm font-semibold tracking-[-0.01em]"}>
              {brand}
            </span>
          </div>
          <h1 className="font-serif text-[clamp(32px,6vw,46px)] font-medium leading-[1.05] tracking-[-0.02em]">
            Find your stay
          </h1>
          <p className="mt-3 text-lead leading-[1.6] text-secondary">{subtitle}</p>
        </div>

        {/* grid of cards */}
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((c, i) => (
            <Link
              key={c.href}
              to={c.href}
              className="group flex flex-col overflow-hidden rounded-panel border border-line bg-surface transition-all duration-200 hover:-translate-y-[3px] hover:border-accent hover:shadow-[0_22px_44px_-28px_rgba(70,55,35,0.5)]"
            >
              <div
                className="relative aspect-[3/2] w-full overflow-hidden"
                style={{ background: c.photo ? undefined : HATCH }}
              >
                {c.photo && (
                  <img
                    {...imageProps(c.photo, IMAGE_SIZES.pickerCard)}
                    alt={c.name}
                    // The first card is the LCP candidate on a phone; the first
                    // row (three cards) is on screen at desktop. Everything
                    // after that is below the fold on both, so it must not be
                    // preloaded at full size ahead of the hero card.
                    {...(i === 0 ? { fetchPriority: "high" as const } : {})}
                    {...(i >= 3 ? { loading: "lazy" as const } : {})}
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                )}
                <span
                  className="absolute left-3 top-3 rounded-full px-2.5 py-[5px] text-micro font-bold uppercase tracking-[0.04em]"
                  style={{ background: "rgba(255,253,250,0.92)", color: "#5a5145" }}
                >
                  {c.tag}
                </span>
              </div>
              <div className="flex flex-1 flex-col p-[22px_24px]">
                {c.meta && (
                  <div className="mb-1.5 text-label font-semibold uppercase tracking-[0.1em] text-muted">
                    {c.meta}
                  </div>
                )}
                <h2 className="font-serif text-title-md font-semibold tracking-[-0.01em] group-hover:text-accent">
                  {c.name}
                </h2>
                {c.blurb && (
                  <p className="mt-2 line-clamp-2 text-body leading-[1.55] text-secondary">
                    {c.blurb}
                  </p>
                )}
                <span className="mt-auto pt-4 text-body font-semibold text-accent">{c.cta}</span>
              </div>
            </Link>
          ))}
        </div>
      </div>
    </main>
  );
}
