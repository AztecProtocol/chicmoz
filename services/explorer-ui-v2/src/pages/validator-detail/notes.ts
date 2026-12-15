import {
  type ChicmozL1ValidatorL1Events,
  L1_VALIDATOR_QUEUE_EVENTS_MAX,
  L1_VALIDATOR_STATE_EVENTS_MAX,
} from "@chicmoz-pkg/types";

/** The route serves finalized events only. */
export const L1_FINALITY_NOTE =
  "L1 events appear once final, about 15 min after their transaction";

/** What the route's two caps left out, or null when it left nothing out. */
export const truncatedNote = ({
  state,
  queue,
}: ChicmozL1ValidatorL1Events["truncated"]): string | null => {
  const listed = [
    state
      ? `the newest ${L1_VALIDATOR_STATE_EVENTS_MAX} stake and exit events`
      : null,
    queue ? `the newest ${L1_VALIDATOR_QUEUE_EVENTS_MAX} queue events` : null,
  ].filter((part) => part !== null);
  return listed.length > 0
    ? `older events not shown: only ${listed.join(" and ")} are listed`
    : null;
};
