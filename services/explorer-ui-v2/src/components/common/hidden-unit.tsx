import { type FC } from "react";

/**
 * A unit after an amount that only assistive technology reads, for a cell
 * whose column header shows the unit but is not tied to the cell. The unit is
 * generated content, which a copy of the amount leaves out.
 */
export const HiddenUnit: FC<{ unit: string }> = ({ unit }) => (
  <span className="sr-only hidden-unit" data-unit={unit} />
);
