import {
  type ChicmozL1L2ValidatorExit,
  type ChicmozL1L2ValidatorObservation,
} from "@chicmoz-pkg/types";
import { type FC } from "react";
import {
  AddressEtherscanLink,
  DetailField,
  TokenEtherscanLink,
} from "~/components/common";
import { ageStr, fmtNum, toIsoUtc, truncateHashString } from "~/lib/utils";
import { type TokenUnit, formatTokenExact } from "~/lib/validator-timeline";

interface Props {
  exit: ChicmozL1L2ValidatorExit;
  /** The L1 read the exit comes from. */
  asOf: ChicmozL1L2ValidatorObservation;
  /** From `validatorDisplayState`, so it follows the page's clock. */
  unlock: string;
  unit: TokenUnit;
  stakingAssetAddress?: string;
}

/** The open exit as of the last L1 read of the validator, which nothing refreshes until its next staking event. */
export const ValidatorExitPanel: FC<Props> = ({
  exit,
  asOf,
  unlock,
  unit,
  stakingAssetAddress,
}) => {
  const unlocksAt = toIsoUtc(exit.exitableAt);
  const readAt = toIsoUtc(asOf.observedAt);
  const readAge = ageStr(asOf.observedAt);
  const block =
    asOf.l1BlockNumber === undefined
      ? null
      : `block ${fmtNum(asOf.l1BlockNumber)}`;
  return (
    <div className="panel validator-exit">
      <div className="panel-head">
        <h3>
          Exit<span className="tag">read from L1</span>
        </h3>
      </div>
      <div className="kv-grid">
        <DetailField label="Amount" width="wide">
          {formatTokenExact(String(exit.amount), unit.decimals)}{" "}
          <TokenEtherscanLink
            symbol={unit.symbol}
            address={stakingAssetAddress}
          />
        </DetailField>
        <DetailField label="Unlocks" width="wide">
          {unlocksAt === "—" ? (
            unlock
          ) : (
            <>
              {unlocksAt} <span className="exit-unlock">· {unlock}</span>
            </>
          )}
        </DetailField>
        <DetailField label="Recipient" width="wide">
          {exit.isRecipient ? (
            <AddressEtherscanLink address={exit.recipientOrWithdrawer} />
          ) : (
            <>
              not named{" "}
              <span className="mute">
                · the withdrawer{" "}
                <AddressEtherscanLink
                  address={exit.recipientOrWithdrawer}
                  content={truncateHashString(
                    exit.recipientOrWithdrawer,
                    10,
                    8,
                  )}
                  title="View withdrawer on Etherscan"
                />{" "}
                must name one before the stake can be withdrawn
              </span>
            </>
          )}
        </DetailField>
        <DetailField label="As of" width="wide">
          {["L1 read", block, readAt === "—" ? "date unavailable" : readAt]
            .filter((part) => part !== null)
            .join(" · ")}
          {readAge === "—" ? null : <span className="mute"> · {readAge}</span>}
          <span className="mute">
            {" "}
            · read again at the validator's next final L1 staking event
          </span>
        </DetailField>
      </div>
    </div>
  );
};
