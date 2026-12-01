import { type ChicmozL2CheckpointProof } from "@chicmoz-pkg/types";
import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import { ageStr, fmtNum, truncateHashString } from "~/lib/utils";
import {
  AddressEtherscanLink,
  EtherscanResourceLink,
  TxEtherscanLink,
} from "./token-etherscan-link";

type Props = {
  proofs: readonly ChicmozL2CheckpointProof[];
  /** The page's own checkpoint, whose number is shown without a link. */
  checkpointNumber?: bigint;
};

/** Epoch proofs, one row per prover and end checkpoint. */
export const ProofsTable: FC<Props> = ({ proofs, checkpointNumber }) => (
  <>
    <div className="table-head checkpoint-proof-cols">
      <div>Prover</div>
      <div>Proof tx</div>
      <div className="right">End checkpoint</div>
      <div className="right">L1 block</div>
      <div className="right">Age</div>
    </div>
    {proofs.map((proof) => (
      <div
        key={`${proof.lastCheckpointNumber}-${proof.proverId}`}
        className="trow checkpoint-proof-cols"
      >
        <AddressEtherscanLink
          address={proof.proverId}
          content={truncateHashString(proof.proverId, 10, 8)}
          title="View prover on Etherscan"
        />
        <TxEtherscanLink
          txHash={proof.l1TransactionHash ?? undefined}
          content={
            proof.l1TransactionHash
              ? truncateHashString(proof.l1TransactionHash, 10, 8)
              : "—"
          }
          eventLog
          title="View proof verification transaction on Etherscan"
        />
        <span className="num">
          {proof.lastCheckpointNumber === checkpointNumber ? (
            `#${fmtNum(proof.lastCheckpointNumber)}`
          ) : (
            <Link
              to="/checkpoints/$checkpointNumber"
              params={{
                checkpointNumber: proof.lastCheckpointNumber.toString(),
              }}
            >
              #{fmtNum(proof.lastCheckpointNumber)}
            </Link>
          )}
        </span>
        <span className="num">
          <EtherscanResourceLink
            content={`#${fmtNum(proof.l1BlockNumber)}`}
            address={proof.l1BlockNumber.toString()}
            resource="block"
            title="View L1 block on Etherscan"
          />
        </span>
        <span className="age">{ageStr(proof.l1BlockTimestamp)}</span>
      </div>
    ))}
  </>
);
