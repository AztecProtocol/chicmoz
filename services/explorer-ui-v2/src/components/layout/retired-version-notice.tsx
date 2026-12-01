import { type FC, useSyncExternalStore } from "react";
import { DEPLOYMENT_STATUS, V5_RETIRED_NOTICE } from "~/service/constants";
import {
  dismissRetiredNotice,
  isRetiredNoticeDismissed,
  subscribeToRetiredNotice,
} from "./retired-notice-dismissal";

const TITLE_ID = "retired-notice-title";
const BODY =
  "Alpha V5 rollup is no longer supported. Its blocks, transactions and contracts are no longer available on this site, nor via the API. AztecScan will continue to index and support Alpha V6 normally.";

const Notice: FC = () => {
  const dismissed = useSyncExternalStore(
    subscribeToRetiredNotice,
    isRetiredNoticeDismissed,
    isRetiredNoticeDismissed,
  );

  if (dismissed) {
    return null;
  }

  return (
    <section className="retired-notice" aria-labelledby={TITLE_ID}>
      <span className="retired-notice-tag">Notice</span>
      <div className="retired-notice-text">
        <strong id={TITLE_ID}>Alpha V5 no longer supported</strong>
        <p>{BODY}</p>
      </div>
      <button
        type="button"
        className="retired-notice-dismiss"
        onClick={dismissRetiredNotice}
      >
        Dismiss
      </button>
    </section>
  );
};

/**
 * Tells visitors that Alpha V5 is no longer supported; a non-canonical build
 * shows the version banner instead and never this notice.
 */
export const RetiredVersionNotice: FC = () =>
  V5_RETIRED_NOTICE && DEPLOYMENT_STATUS === "canonical" ? <Notice /> : null;
