import { afterAll, describe, expect, it, vi } from "vitest";
import { placeholderFits } from "./placeholder-fits";

const HINT = "search number, hash or address…";

// A page whose text draws 7 px a character plus the word spacing at each
// space, and whose search input is a border box with 38 px of padding and a
// 1 px border on each side.
const page = { inputWidth: "", placeholder: {} as Record<string, string> };
const input = { kind: "input" };
type Probe = {
  textContent: string;
  style: Record<string, string> & {
    setProperty: (name: string, value: string) => void;
  };
  remove: () => void;
};
vi.stubGlobal("document", {
  createElement: (): Probe => ({
    textContent: "",
    style: {
      setProperty(name: string, value: string) {
        this[name] = value;
      },
    } as Probe["style"],
    remove: () => undefined,
  }),
  body: { appendChild: () => undefined },
});
vi.stubGlobal("getComputedStyle", (element: object, pseudo?: string) => {
  if (element !== input) {
    const probe = element as Probe;
    const spaces = probe.textContent.split(" ").length - 1;
    const wordSpacing = parseFloat(probe.style["word-spacing"] ?? "") || 0;
    return { width: `${probe.textContent.length * 7 + spaces * wordSpacing}px` };
  }
  if (pseudo === "::placeholder") {
    return { getPropertyValue: (name: string) => page.placeholder[name] ?? "" };
  }
  return {
    width: page.inputWidth,
    boxSizing: "border-box",
    borderLeftWidth: "1px",
    borderRightWidth: "1px",
    paddingLeft: "38px",
    paddingRight: "38px",
  };
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("placeholderFits", () => {
  it("fits the hint with a pixel to spare in the fractional room inside the padding, counting the placeholder's word spacing", () => {
    // The hint draws 31 × 7 = 217 px; the padding and borders take 78 px.
    const fits = (inputWidth: string, placeholder: Record<string, string>) => {
      page.inputWidth = inputWidth;
      page.placeholder = placeholder;
      return placeholderFits(input as unknown as HTMLInputElement, HINT);
    };
    expect([
      fits("296.5px", {}),
      fits("295.5px", {}),
      fits("296.5px", { "word-spacing": "1px" }),
    ]).toEqual([true, false, false]);
  });
});
