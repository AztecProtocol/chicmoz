import { getL1NetworkId } from "@chicmoz-pkg/types";
import { type FC } from "react";
import { L2_NETWORK_ID } from "~/service/constants";
import { ExternalAnchor } from "./external-anchor";

interface Props {
  content: string;
  endpoint: string;
  className?: string;
  showExternalLinkIcon?: boolean;
  title?: string;
  /** The accessible name of a link without visible text. */
  ariaLabel?: string;
}

const ETHERSCAN_URL = (() => {
  const l1NetworkId = getL1NetworkId(L2_NETWORK_ID);
  if (l1NetworkId === "ETH_MAINNET") {
    return "https://etherscan.io";
  }
  if (l1NetworkId === "ETH_SEPOLIA") {
    return "https://sepolia.etherscan.io";
  }
  return undefined;
})();

export const EtherscanAddressLink: FC<Props> = ({
  content,
  endpoint,
  className,
  showExternalLinkIcon,
  title = "View on Etherscan",
  ariaLabel,
}) => {
  if (!ETHERSCAN_URL) {
    return <span className={className}>{content}</span>;
  }

  return (
    <ExternalAnchor
      href={`${ETHERSCAN_URL}${endpoint}`}
      className={`etherscan-link${className ? ` ${className}` : ""}`}
      title={title}
      aria-label={ariaLabel}
      icon={showExternalLinkIcon}
    >
      {content}
    </ExternalAnchor>
  );
};
