import { type UseQueryResult } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The list's one state, kept across renders as React keeps a mounted list's.
const kept = vi.hoisted(() => ({ view: undefined as unknown }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useState: (initial: unknown) => {
    kept.view ??= initial;
    return [
      kept.view,
      (next: unknown) => {
        kept.view = typeof next === "function" ? next(kept.view) : next;
      },
    ];
  },
}));

const { useNumberPages } = await import("./use-number-pages");

type Row = { number: bigint };
type Pages = ReturnType<typeof useNumberPages<Row>>;

// A list holding every number from `newest` down to 0, empty while undefined.
let newest: bigint | undefined;
const useList = (from: bigint | undefined, limit: number) => {
  const high = from === undefined || from > (newest ?? -1n) ? newest : from;
  const data =
    high === undefined
      ? []
      : Array.from({ length: limit }, (_, i) => ({
          number: high - BigInt(i),
        })).filter(({ number }) => number >= 0n);
  return { data, isPending: false, isError: false } as UseQueryResult<Row[]>;
};

const renderWith = (head: bigint | undefined, bottom = 0n) => {
  newest = head;
  let pages: Pages | undefined;
  const List = () => {
    pages = useNumberPages({
      useList,
      size: 10,
      bottom,
      numberOf: (row: Row) => row.number,
    });
    return null;
  };
  renderToStaticMarkup(<List />);
  if (!pages) {
    throw new Error("the list did not render");
  }
  return pages;
};
const numbersOf = (pages: Pages) => pages.slots?.map(({ number }) => number);
const down = (high: bigint, count: number) =>
  Array.from({ length: count }, (_, i) => high - BigInt(i));

beforeEach(() => {
  kept.view = undefined;
});

describe("useNumberPages", () => {
  it("keeps the numbers of a page turned to while newer rows arrive", () => {
    renderWith(27n).setPage(1);
    const pages = renderWith(28n);

    expect(pages.page).toBe(1);
    expect(numbersOf(pages)).toEqual(down(17n, 10));
  });

  it("follows the newest row again when a rising bottom leaves only the first page", () => {
    renderWith(19n).setPage(1);
    const pages = renderWith(20n, 15n);

    expect([pages.page, pages.totalPages]).toEqual([0, 1]);
    expect(numbersOf(pages)).toEqual(down(20n, 6));
  });

  it("shows the empty list when the list empties under a later page", () => {
    renderWith(27n).setPage(1);
    const pages = renderWith(undefined);

    expect([pages.page, pages.isEmpty, pages.slots]).toEqual([
      0,
      true,
      undefined,
    ]);
  });

  it("moves a later page's pin down to a newest row below it, and keeps it there", () => {
    renderWith(40n).setPage(2);

    expect(numbersOf(renderWith(35n))).toEqual(down(15n, 10));
    expect(numbersOf(renderWith(37n))).toEqual(down(15n, 10));
  });
});
