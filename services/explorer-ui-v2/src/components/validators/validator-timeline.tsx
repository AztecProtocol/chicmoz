import { type FC, type ReactNode, useState } from "react";
import { TxEtherscanLink } from "~/components/common";
import { ageStr, fmtNum, toIsoUtc, truncateHashString } from "~/lib/utils";
import {
  type QueueEventRun,
  type TimelineEntry,
} from "~/lib/validator-timeline";

const SOURCE_LABELS: Record<TimelineEntry["source"], string> = {
  l1Event: "L1 event",
  l1Read: "L1 read",
  queueRun: "L1 events",
  rollCall: "roll call",
};

// A shortened address, which keeps its letter case in an uppercased title.
const SHORT_ADDRESS = /(0x[0-9a-fA-F]+…[0-9a-fA-F]+)/;

interface RowProps {
  entry: TimelineEntry;
  children?: ReactNode;
}

const TimelineRow: FC<RowProps> = ({ entry, children }) => {
  const iso = toIsoUtc(entry.at);
  const [day, time] = iso.split(" ");
  return (
    <div className="tl-item">
      <div className="tl-date">
        {time ? (
          <>
            {day}
            <br />
            {time.slice(0, 5)} UTC
            <br />
            <span className="ago">{ageStr(entry.at)}</span>
          </>
        ) : (
          "date unavailable"
        )}
      </div>
      <div className="tl-node">
        <div className={`d ${entry.tone}`} />
      </div>
      <div className="tl-body">
        <div className="evt">
          {entry.title.split(SHORT_ADDRESS).map((part, i) =>
            i % 2 ? (
              <span key={i} className="tl-addr">
                {part}
              </span>
            ) : (
              part
            ),
          )}
          <span className="tag-chip">{SOURCE_LABELS[entry.source]}</span>
        </div>
        <div className="desc">
          {entry.details.join(" · ")}
          {entry.source === "l1Event" ? (
            <>
              {entry.details.length > 0 ? " · " : ""}L1 block{" "}
              {fmtNum(entry.event.l1BlockNumber)}
              {entry.event.l1TransactionHash ? (
                <>
                  {" · "}
                  <TxEtherscanLink
                    txHash={entry.event.l1TransactionHash}
                    content={`tx ${truncateHashString(entry.event.l1TransactionHash, 8, 4)}`}
                    eventLog
                  />
                </>
              ) : null}
            </>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
};

const QueueRunRows: FC<{ run: QueueEventRun }> = ({ run }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <TimelineRow entry={run}>
        {" · "}
        <button
          type="button"
          className="tl-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "hide" : `show all ${run.items.length}`}
        </button>
      </TimelineRow>
      {open
        ? run.items.map((item, i) => <TimelineRow key={i} entry={item} />)
        : null}
    </>
  );
};

interface Props {
  entries: TimelineEntry[];
  emptyMessage?: string;
  footer?: ReactNode;
}

export const ValidatorTimeline: FC<Props> = ({
  entries,
  emptyMessage,
  footer,
}) => (
  <div className="timeline">
    {entries.map((entry, i) => {
      // A legacy event may have no log index, so no field set is unique.
      const key = `${entry.source}-${entry.at}-${i}`;
      return entry.source === "queueRun" ? (
        <QueueRunRows key={key} run={entry} />
      ) : (
        <TimelineRow key={key} entry={entry} />
      );
    })}
    {entries.length === 0 && emptyMessage ? (
      <div className="empty-state">{emptyMessage}</div>
    ) : null}
    {footer ? <div className="timeline-note">{footer}</div> : null}
  </div>
);
