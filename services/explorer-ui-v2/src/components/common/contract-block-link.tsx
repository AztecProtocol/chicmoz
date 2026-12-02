import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import { fmtNum, truncateHashString } from "~/lib/utils";

// The API's block hash for a protocol contract, which no block deployed.
const NO_BLOCK = `0x${"0".repeat(64)}`;

type Props = {
  blockHash: string;
  /** Absent from answers of an API that predates the field. */
  blockHeight?: bigint;
  orphaned?: boolean;
};

/**
 * The block that deployed a contract instance or registered a class, by
 * number. It links by hash: a height names whichever block is canonical there
 * when the link is followed, and an orphaned block is not.
 */
export const ContractBlockLink: FC<Props> = ({
  blockHash,
  blockHeight,
  orphaned,
}) => {
  if (blockHash === NO_BLOCK) {
    return <span className="mute">protocol contract · present from genesis</span>;
  }
  return (
    <>
      <Link to="/blocks/$blockNumber" params={{ blockNumber: blockHash }}>
        {blockHeight === undefined
          ? truncateHashString(blockHash, 10, 8)
          : `#${fmtNum(blockHeight)}`}
      </Link>
      {orphaned && <span className="mute"> · no longer on the chain</span>}
    </>
  );
};
