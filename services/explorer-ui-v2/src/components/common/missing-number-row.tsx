import { type FC } from "react";
import { fmtNum } from "~/lib/utils";

/** A static row for a number of a numbered page that the list does not have. */
export const MissingNumberRow: FC<{
  number: bigint;
  columns: string;
  note: string;
}> = ({ number, columns, note }) => (
  <div className={`trow ${columns} missing-row`}>
    <span className="h">
      <span className="pfx">#</span>
      {fmtNum(number)}
    </span>
    <span className="missing-note">{note}</span>
  </div>
);
