import { type FC } from "react";

/**
 * A unit after an amount that only assistive technology reads, for a cell
 * whose column header shows the unit but is not tied to the cell.
 */
export const HiddenUnit: FC<{ unit: string }> = ({ unit }) => (
  <span className="sr-only"> {unit}</span>
);
