// Pages over a run of consecutive numbers, highest first, as the blocks list
// pages heights: page k holds the `size` numbers below the first k pages', so
// page numbers come from the newest number alone and a number the API does
// not list leaves its place empty instead of shifting every later page.

export type NumberPage = { high: bigint; low: bigint };

/** The page a reader is on, and on a later page the newest number when they left the first. */
export type PageView = { page: number; top?: bigint };

// A bottom above the top (a list whose only numbers lie below it) is not
// that list's bottom: its pages run down to 0, so there is always a first
// page and none above the top.
const floorOf = (top: bigint, bottom: bigint) => (bottom > top ? 0n : bottom);

/** The pages that cover `bottom..top`, at least one. */
export const pageCount = (top: bigint, bottom: bigint, size: number): number =>
  Number((top - floorOf(top, bottom)) / BigInt(size)) + 1;

/** The numbers of `page`, at most `size` of them and none below `bottom`. */
export const pageNumbers = (
  top: bigint,
  bottom: bigint,
  size: number,
  page: number,
): NumberPage => {
  const floor = floorOf(top, bottom);
  const high = top - BigInt(page) * BigInt(size);
  const low = high - BigInt(size - 1);
  return { high, low: low < floor ? floor : low };
};

/**
 * The view after turning to `next`: a later page keeps the newest number of
 * the moment the reader left the first page, so a new row shifts no page;
 * the first page follows the newest row again.
 */
export const turnPage = (
  view: PageView,
  next: number,
  headTop: bigint | undefined,
): PageView =>
  next === 0 ? { page: 0 } : { page: next, top: view.top ?? headTop };

/**
 * The view the list shows once its newest row is known (`headTop`, undefined
 * for an empty list): the page clamped to the pages counted from its pin,
 * and no pin on the first page, which follows the newest row. A pin never
 * lies above the newest row: rows removed above it move it down, so no page
 * counts numbers the list no longer holds, and an empty list has only its
 * first page. Returns `view` itself when it already is that.
 */
export const settleView = (
  view: PageView,
  headTop: bigint | undefined,
  bottom: bigint,
  size: number,
): PageView => {
  if (view.page === 0 || headTop === undefined) {
    return view.page === 0 && view.top === undefined ? view : { page: 0 };
  }
  const top = view.top === undefined || view.top > headTop ? headTop : view.top;
  const page = Math.min(view.page, pageCount(top, bottom, size) - 1);
  if (page === 0) {
    return { page: 0 };
  }
  return page === view.page && top === view.top ? view : { page, top };
};

/** Each number of `page`, highest first, with the row of that number or undefined. */
export const pageSlots = <T>(
  { high, low }: NumberPage,
  rows: readonly T[],
  numberOf: (row: T) => bigint,
): { number: bigint; row: T | undefined }[] => {
  const byNumber = new Map(rows.map((row) => [numberOf(row), row]));
  const slots = [];
  for (let number = high; number >= low; number--) {
    slots.push({ number, row: byNumber.get(number) });
  }
  return slots;
};
