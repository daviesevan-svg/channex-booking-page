// A search field over every Google Fonts family, for the design screen.
//
// A native <datalist>: ~2,000 names is nothing for the browser to filter, and it
// keeps keyboard, screen-reader and mobile behaviour the platform's own. Only a
// name that is IN the catalogue counts as a choice — the hidden input carries
// the canonical spelling, so free text can never reach the save.

import { useState } from "react";

import { findGoogleFont, googleFonts } from "~/lib/google-fonts";
import { useAdminT } from "~/lib/admin-i18n";

const DATALIST_ID = "google-font-families";

/** The family list both pickers search. Render once per page. */
export function GoogleFontDatalist() {
  return (
    <datalist id={DATALIST_ID}>
      {googleFonts().map((f) => (
        <option key={f.family} value={f.family} />
      ))}
    </datalist>
  );
}

export function GoogleFontPicker({
  name,
  label,
  value,
  placeholder,
  onPick,
}: {
  /** Form field the canonical family is submitted as ("" = the pair's face). */
  name: string;
  label: string;
  /** The current choice, canonical name or "". */
  value: string;
  placeholder: string;
  /** Called with a catalogue family, or "" when cleared. */
  onPick: (family: string) => void;
}) {
  const t = useAdminT();
  const [text, setText] = useState(value);
  const typed = text.trim();
  const match = typed ? findGoogleFont(typed) : undefined;
  const invalid = typed !== "" && !match;

  const change = (next: string) => {
    setText(next);
    const found = findGoogleFont(next);
    if (found) onPick(found.family);
    else if (!next.trim()) onPick("");
  };

  return (
    <label className="block text-[13px] font-semibold text-secondary">
      {label}
      <div className="mt-1.5 flex items-center gap-2">
        <input
          type="text"
          list={DATALIST_ID}
          value={text}
          onChange={(e) => change(e.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-[10px] border border-line-alt bg-surface-alt px-3.5 py-[9px] text-[14px] font-normal text-ink outline-none focus:border-accent"
        />
        {text && (
          <button
            type="button"
            onClick={() => change("")}
            className="text-[12px] font-semibold text-muted hover:text-accent"
          >
            {t("brandFontClear")}
          </button>
        )}
      </div>
      {/* What is saved: the last valid choice while the operator is mid-typing. */}
      <input type="hidden" name={name} value={value} />
      {invalid && <span className="mt-1 block text-[12px] font-normal text-amber-700">{t("brandFontPickFromList")}</span>}
    </label>
  );
}
