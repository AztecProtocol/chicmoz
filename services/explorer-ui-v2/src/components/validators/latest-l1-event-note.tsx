import { type ChicmozL1ValidatorL1Event } from "@chicmoz-pkg/types";
import { type FC } from "react";
import { TxEtherscanLink } from "~/components/common";
import { ageStr, cn, formatStake, truncateHashString } from "~/lib/utils";
import {
  type TokenUnit,
  formatTokenExact,
  l1EventTitle,
} from "~/lib/validator-timeline";

interface Props {
  /** The newest state-changing event; null when there is none. */
  event: ChicmozL1ValidatorL1Event | null;
  unit: TokenUnit;
  /** A list row's line: short amount, no transaction link. */
  compact?: boolean;
  className?: string;
}

/** States the event only: the roll call cannot tell which event, if any, took the validator out of the active set. */
export const LatestL1EventNote: FC<Props> = ({
  event,
  unit,
  compact,
  className,
}) => {
  const classes = cn("validator-l1-note", className);
  if (!event) {
    return <span className={classes}>no L1 staking event found</span>;
  }
  const title = compact
    ? l1EventTitle(
        event,
        (amount) => formatStake(amount, unit.decimals),
        (address) => truncateHashString(address, 6, 4),
      )
    : l1EventTitle(
        event,
        (amount) => `${formatTokenExact(amount, unit.decimals)} ${unit.symbol}`,
      );
  return (
    <span className={classes}>
      {compact ? "latest L1: " : "latest L1 staking event: "}
      <b>{title}</b> · {ageStr(event.l1BlockTimestamp)}
      {!compact && event.l1TransactionHash ? (
        <>
          {" · "}
          <TxEtherscanLink
            txHash={event.l1TransactionHash}
            content={`tx ${truncateHashString(event.l1TransactionHash, 8, 4)}`}
            eventLog
          />
        </>
      ) : null}
    </span>
  );
};
