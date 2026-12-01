import { ExternalLink } from "lucide-react";
import { type AnchorHTMLAttributes, type FC } from "react";
import { toExternalHref } from "~/lib/external-href";

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "target" | "rel"> & {
  href: string;
  /** Off only for a compact unit suffix, such as a token symbol after an amount. */
  icon?: boolean;
};

/**
 * Every link that leaves the site: a new tab, no opener, and the
 * external-link icon. Only an absolute http(s) `href` makes a link; any
 * other renders the children as plain text. The visible text stays the
 * accessible name; `title` is only a tooltip.
 */
export const ExternalAnchor: FC<Props> = ({
  children,
  icon = true,
  href,
  ...anchor
}) => {
  const externalHref = toExternalHref(href);
  if (!externalHref) {
    return <span className={anchor.className}>{children}</span>;
  }
  return (
    <a
      href={externalHref}
      {...anchor}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
      {icon ? <ExternalLink className="ext" size={12} aria-hidden /> : null}
    </a>
  );
};
