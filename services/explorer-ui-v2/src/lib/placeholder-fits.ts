/** Computed properties of the placeholder that change how wide its text draws. */
const TEXT_WIDTH_PROPERTIES = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  // Longhands: the shorthand serializes as "" when only some are set.
  "font-variant-caps",
  "font-variant-numeric",
  "font-variant-ligatures",
  "font-variant-east-asian",
  "font-variant-position",
  "font-variant-alternates",
  "font-feature-settings",
  "font-variation-settings",
  "font-kerning",
  "letter-spacing",
  "word-spacing",
  "text-transform",
] as const;

/** Room left spare, so a box at the exact boundary never clips the text. */
const MARGIN_PX = 1;

/**
 * A resolved length in px; NaN for anything else, such as "auto" on an
 * element with no layout box.
 */
const px = (value: string) =>
  value.endsWith("px") ? parseFloat(value) : Number.NaN;

/**
 * Whether `text` fits, unclipped, inside `input`'s padding when drawn in the
 * input's placeholder style. Both sides are fractional layout widths read
 * from computed styles, which neither rounding nor transforms change; where
 * either has no layout box, the text does not fit. A browser that reports no
 * separate placeholder style gives the input's own, so the check then uses
 * that.
 */
export const placeholderFits = (
  input: HTMLInputElement,
  text: string,
): boolean => {
  const box = getComputedStyle(input);
  const insets =
    box.boxSizing === "border-box"
      ? px(box.borderLeftWidth) +
        px(box.borderRightWidth) +
        px(box.paddingLeft) +
        px(box.paddingRight)
      : 0;
  const room = px(box.width) - insets;
  const placeholder = getComputedStyle(input, "::placeholder");
  const probe = document.createElement("span");
  for (const property of TEXT_WIDTH_PROPERTIES) {
    probe.style.setProperty(property, placeholder.getPropertyValue(property));
  }
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.whiteSpace = "pre";
  probe.style.boxSizing = "content-box";
  probe.textContent = text;
  document.body.appendChild(probe);
  const width = px(getComputedStyle(probe).width);
  probe.remove();
  if (Number.isNaN(room) || Number.isNaN(width)) {
    return false;
  }
  return width + MARGIN_PX <= room;
};
