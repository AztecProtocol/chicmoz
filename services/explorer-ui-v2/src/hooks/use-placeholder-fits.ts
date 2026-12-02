import { type RefObject, useLayoutEffect, useState } from "react";
import { placeholderFits } from "~/lib/placeholder-fits";

/**
 * Whether `text` fits as the input's placeholder. Measured in a layout
 * effect, so the first paint already shows the right text, then again when
 * the input resizes or web fonts finish loading.
 */
export const usePlaceholderFits = (
  ref: RefObject<HTMLInputElement>,
  text: string,
): boolean => {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) {
      return;
    }
    const measure = () => setFits(placeholderFits(input, text));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(input);
    document.fonts.addEventListener("loadingdone", measure);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
    };
  }, [ref, text]);
  return fits;
};
