/**
 * Whether `text` fits, unclipped, inside `input`'s padding when drawn in the
 * input's placeholder font. A browser that reports no separate placeholder
 * style gives the input's own font, so the check then uses that.
 */
export const placeholderFits = (
  input: HTMLInputElement,
  text: string,
): boolean => {
  const box = getComputedStyle(input);
  const font = getComputedStyle(input, "::placeholder");
  // From the border box: an input's clientWidth already leaves out its
  // padding in some browsers and not in others.
  const room =
    input.offsetWidth -
    parseFloat(box.borderLeftWidth) -
    parseFloat(box.borderRightWidth) -
    parseFloat(box.paddingLeft) -
    parseFloat(box.paddingRight);
  const probe = document.createElement("span");
  probe.style.fontFamily = font.fontFamily;
  probe.style.fontSize = font.fontSize;
  probe.style.fontWeight = font.fontWeight;
  probe.style.fontStyle = font.fontStyle;
  probe.style.letterSpacing = font.letterSpacing;
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.whiteSpace = "pre";
  probe.textContent = text;
  document.body.appendChild(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return width <= room;
};
