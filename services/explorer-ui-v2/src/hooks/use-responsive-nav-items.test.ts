import { describe, expect, it } from "vitest";
import { splitByFoldOrder } from "./use-responsive-nav-items";

// The top bar's links in list order, with the order they fold in.
const links = [
  { name: "Blocks", foldOrder: 5 },
  { name: "Checkpoints", foldOrder: 2 },
  { name: "Epochs", foldOrder: 1 },
  { name: "Txs", foldOrder: 4 },
  { name: "Contracts", foldOrder: 3 },
];

describe("splitByFoldOrder", () => {
  it("keeps the items that fold last, in list order, folds the rest in list order, and clamps the slot count to the list", () => {
    const names = (items: { name: string }[]) =>
      items.map((item) => item.name).join(" ");
    expect(
      [6, 5, 4, 3, 2, 1, 0, -1].map((slots) => {
        const { primaryVisible, primaryOverflow } = splitByFoldOrder(
          links,
          slots,
        );
        return [names(primaryVisible), names(primaryOverflow)];
      }),
    ).toEqual([
      ["Blocks Checkpoints Epochs Txs Contracts", ""],
      ["Blocks Checkpoints Epochs Txs Contracts", ""],
      ["Blocks Checkpoints Txs Contracts", "Epochs"],
      ["Blocks Txs Contracts", "Checkpoints Epochs"],
      ["Blocks Txs", "Checkpoints Epochs Contracts"],
      ["Blocks", "Checkpoints Epochs Txs Contracts"],
      ["", "Blocks Checkpoints Epochs Txs Contracts"],
      ["", "Blocks Checkpoints Epochs Txs Contracts"],
    ]);
  });
});
