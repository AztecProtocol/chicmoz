import { type FC } from "react";
import { ExternalAnchor } from "./external-anchor";

interface Props {
  address: string;
  content?: string;
  className?: string;
  title?: string;
}

const DASHTEC_URL = "https://dashtec.xyz";

export const DashtecAddressLink: FC<Props> = ({
  address,
  content,
  className,
  title = "View on Dashtec",
}) => (
  <ExternalAnchor
    href={`${DASHTEC_URL}/sequencers/${address}`}
    className={`dashtec-link${className ? ` ${className}` : ""}`}
    title={title}
  >
    {content ?? address}
  </ExternalAnchor>
);
