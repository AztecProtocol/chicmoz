import { ExternalLink } from "lucide-react";
import { type AnchorHTMLAttributes, type FC } from "react";

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "target" | "rel"> & {
  href: string;
  /** Off only for a compact unit suffix, such as a token symbol after an amount. */
  icon?: boolean;
};

/**
 * Every link that leaves the site: a new tab, no opener, and the
 * external-link icon. The visible text stays the accessible name; `title`
 * is only a tooltip.
 */
export const ExternalAnchor: FC<Props> = ({
  children,
  icon = true,
  ...anchor
}) => (
  <a {...anchor} target="_blank" rel="noopener noreferrer">
    {children}
    {icon ? <ExternalLink className="ext" size={12} aria-hidden /> : null}
  </a>
);
