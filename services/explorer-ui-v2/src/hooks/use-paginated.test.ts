import { describe, expect, it, vi } from "vitest";
import { usePaginated } from "./use-paginated";

// The second page stays requested while the items change under it.
vi.mock("react", () => ({ useState: () => [1, () => undefined] }));

describe("usePaginated", () => {
  it("falls back to the last page when a refresh shrinks the items", () => {
    expect(usePaginated(["a", "b", "c"], 2)).toMatchObject({
      page: 1,
      paged: ["c"],
    });
    expect(usePaginated(["a", "b"], 2)).toMatchObject({
      page: 0,
      paged: ["a", "b"],
    });
  });
});
