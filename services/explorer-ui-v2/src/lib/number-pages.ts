// Pages over a run of consecutive numbers, highest first, as the blocks list
// pages heights: page k holds the `size` numbers below the first k pages', so
// page numbers come from the newest number alone and a number the API does
// not list leaves its place empty instead of shifting every later page.

export type NumberPage = { high: bigint; low: bigint };

/** The pages that cover `bottom..top`. */
export const pageCount = (top: bigint, bottom: bigint, size: number): number =>
  top < bottom ? 0 : Number((top - bottom) / BigInt(size)) + 1;

/** The numbers of `page`, at most `size` of them and none below `bottom`. */
export const pageNumbers = (
  top: bigint,
  bottom: bigint,
  size: number,
  page: number,
): NumberPage => {
  const high = top - BigInt(page) * BigInt(size);
  const low = high - BigInt(size - 1);
  return { high, low: low < bottom ? bottom : low };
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
