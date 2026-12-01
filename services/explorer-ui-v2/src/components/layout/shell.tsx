import { type FC, type ReactNode } from "react";
import { TooltipProvider } from "~/providers/tooltip-provider";
import { Footer } from "./footer";
import { RetiredVersionNotice } from "./retired-version-notice";
import { TopBar, type TopBarActive } from "./top-bar";
import { VersionBanner } from "./version-banner";

interface Props {
  active?: TopBarActive;
  children: ReactNode;
}

/** Every page is wrapped in a `.shell` container with a fixed `TopBar` on top. */
export const Shell: FC<Props> = ({ active, children }) => (
  <TooltipProvider>
    <div className="shell">
      <TopBar active={active} />
      <VersionBanner />
      <RetiredVersionNotice />
      {children}
      <Footer />
    </div>
  </TooltipProvider>
);
