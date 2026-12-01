import { describe, expect, it } from "vitest";
import { turnPage } from "./number-pages";

describe("turnPage", () => {
  it("keeps the newest number of the moment the reader left the first page until they return to it", () => {
    const later = turnPage({ page: 0 }, 2, 27n);
    const further = turnPage(later, 3, 30n);

    expect([later, further, turnPage(further, 0, 30n)]).toEqual([
      { page: 2, top: 27n },
      { page: 3, top: 27n },
      { page: 0 },
    ]);
  });
});
