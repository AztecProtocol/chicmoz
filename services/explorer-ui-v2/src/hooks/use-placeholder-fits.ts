import { type RefObject, useLayoutEffect, useState } from "react";
import { placeholderFits } from "~/lib/placeholder-fits";

/**
 * Whether `text` fits as the input's placeholder. Measures the input `ref`
 * holds at mount: in a layout effect, so the first paint already shows the
 * right text, then again when the input resizes, when web fonts finish
 * loading and once they are ready. Where the browser lacks a font API or a
 * ResizeObserver, those later measurements are skipped.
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
    let mounted = true;
    const measure = () => {
      if (mounted) {
        setFits(placeholderFits(input, text));
      }
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(input);
    const fonts: FontFaceSet | undefined = document.fonts;
    fonts?.addEventListener("loadingdone", measure);
    // Some engines never fire `loadingdone`; `ready` settles either way.
    fonts?.ready.then(measure, () => undefined);
    return () => {
      mounted = false;
      observer?.disconnect();
      fonts?.removeEventListener("loadingdone", measure);
    };
  }, [ref, text]);
  return fits;
};
