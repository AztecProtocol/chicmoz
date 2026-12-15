import { type ChicmozL1ValidatorL1Events } from "@chicmoz-pkg/types";
import { type FC } from "react";
import { AddressEtherscanLink } from "~/components/common";
import { ConsoleHead, type ConsoleCrumb, Shell } from "~/components/layout";
import { LatestL1EventNote } from "~/components/validators/latest-l1-event-note";
import { ValidatorTimeline } from "~/components/validators/validator-timeline";
import {
  type TokenUnit,
  buildValidatorTimeline,
  foldQueueRuns,
  newestStateEvent,
} from "~/lib/validator-timeline";
import { L1_FINALITY_NOTE, truncatedNote } from "./notes";

interface Props {
  address: string;
  crumbs: ConsoleCrumb[];
  l1Events: ChicmozL1ValidatorL1Events;
  unit: TokenUnit;
}

/**
 * An address with L1 staking events but no validator of the current rollup:
 * a queue entry not yet processed, a validator not yet listed by the roll
 * call, or one that left before the explorer first saw it. No status is
 * claimed.
 */
export const L1EventsOnly: FC<Props> = ({
  address,
  crumbs,
  l1Events,
  unit,
}) => {
  const { events, truncated } = l1Events;
  const latest = newestStateEvent(events);
  return (
    <Shell active="validators">
      <ConsoleHead crumbs={crumbs} />
      <div className="detail-header">
        <div className="kicker">Address · L1 staking events only</div>
        <h1 className="sans">Validator</h1>
        <div className="subhash">
          <AddressEtherscanLink address={address} />
        </div>
        <div className="meta-row">
          <span className="tag-chip">not listed by the roll call</span>
          <span className="meta-line">
            no validator record for the current rollup · {events.length}
            {truncated.state || truncated.queue ? "+" : ""} L1 staking{" "}
            {events.length === 1 ? "event" : "events"}
          </span>
        </div>
        {latest ? <LatestL1EventNote event={latest} unit={unit} /> : null}
      </div>
      <div className="panel">
        <div className="panel-head">
          <h3>L1 staking events</h3>
          <span className="panel-note">{L1_FINALITY_NOTE}</span>
        </div>
        <ValidatorTimeline
          entries={foldQueueRuns(buildValidatorTimeline([], events, unit))}
          emptyMessage="no L1 staking events"
          footer={truncatedNote(truncated)}
        />
      </div>
    </Shell>
  );
};
