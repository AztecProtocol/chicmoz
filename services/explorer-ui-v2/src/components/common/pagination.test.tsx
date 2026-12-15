import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Pagination } from "./pagination";

const nextButton = (markup: string) =>
  /<button[^>]*aria-label="next page"[^>]*>/.exec(markup)?.[0] ?? "";

describe("Pagination", () => {
  // One known page renders the short form, which offered a next page that
  // shows nothing; only a total left unknown may offer one.
  it.each([
    ["a known single page", { totalPages: 1 }, true],
    ["an unknown total", { hasMore: true }, false],
  ])("next page with %s", (_, props, disabled) => {
    const markup = renderToStaticMarkup(
      <Pagination page={0} onPageChange={() => undefined} {...props} />,
    );
    expect(nextButton(markup).includes("disabled")).toBe(disabled);
  });
});
