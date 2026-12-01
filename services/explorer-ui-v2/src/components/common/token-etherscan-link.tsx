import { type FC } from "react";
import { EtherscanAddressLink } from "./etherscan-address-link";

type EtherscanResource = "address" | "block" | "token" | "tx";

interface EtherscanResourceLinkProps {
  content: string;
  address?: string;
  resource: EtherscanResource;
  className?: string;
  title?: string;
}

export const EtherscanResourceLink: FC<EtherscanResourceLinkProps> = ({
  content,
  address,
  resource,
  className,
  title,
}) => {
  if (!address) {
    return <span className={className}>{content}</span>;
  }

  return (
    <EtherscanAddressLink
      content={content}
      endpoint={`/${resource}/${address}`}
      className={className}
      title={title ?? `View ${resource} on Etherscan`}
    />
  );
};

interface TokenEtherscanLinkProps {
  symbol: string;
  address?: string;
  className?: string;
}

/** A token symbol after an amount: a unit suffix, so it carries no external-link icon. */
export const TokenEtherscanLink: FC<TokenEtherscanLinkProps> = ({
  symbol,
  address,
  className,
}) =>
  address ? (
    <EtherscanAddressLink
      content={symbol}
      endpoint={`/token/${address}`}
      className={className}
      showExternalLinkIcon={false}
      title="View token on Etherscan"
    />
  ) : (
    <span className={className}>{symbol}</span>
  );

interface AddressEtherscanLinkProps {
  address?: string;
  content?: string;
  className?: string;
  title?: string;
}

export const AddressEtherscanLink: FC<AddressEtherscanLinkProps> = ({
  address,
  content,
  className,
  title,
}) => (
  <EtherscanResourceLink
    content={content ?? address ?? "—"}
    address={address}
    resource="address"
    className={className}
    title={title ?? "View address on Etherscan"}
  />
);

interface TxEtherscanLinkProps {
  txHash?: string;
  content?: string;
  className?: string;
  title?: string;
  eventLog?: boolean;
}

export const TxEtherscanLink: FC<TxEtherscanLinkProps> = ({
  txHash,
  content,
  className,
  title,
  eventLog = false,
}) => {
  if (!txHash) {
    return <span className={className}>{content ?? "—"}</span>;
  }

  return (
    <EtherscanAddressLink
      content={content ?? txHash}
      endpoint={`/tx/${txHash}${eventLog ? "#eventlog" : ""}`}
      className={className}
      title={title ?? "View transaction on Etherscan"}
    />
  );
};
