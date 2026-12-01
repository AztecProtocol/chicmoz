import { Link } from "@tanstack/react-router";
import { type FC } from "react";

interface Props {
  content: string;
  payloadAddress: string;
  className?: string;
  title?: string;
}

/** The governance proposal's page on this site. */
export const ProposalAddressLink: FC<Props> = ({
  content,
  payloadAddress,
  className,
  title = "View proposal details",
}) => (
  <Link
    to="/governance/proposal/$payloadAddress"
    params={{ payloadAddress }}
    className={`proposal-link${className ? ` ${className}` : ""}`}
    title={title}
  >
    {content}
  </Link>
);
