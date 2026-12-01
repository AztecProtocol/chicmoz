import { Link } from "@tanstack/react-router";
import { type FC } from "react";
import { ExternalAnchor } from "~/components/common/external-anchor";
import { VERSION_STRING } from "~/service/constants";

const YEAR = new Date().getFullYear();

/** Quiet footer with legal + about links; lives at the bottom of every page. */
export const Footer: FC = () => (
  <footer className="footer">
    <div className="footer-links">
      <Link to="/about-us">About</Link>
      <span className="sep">·</span>
      <Link to="/privacy-policy">Privacy</Link>
      <span className="sep">·</span>
      <Link to="/terms-and-conditions">Terms</Link>
      <span className="sep">·</span>
      <ExternalAnchor href="https://github.com/AztecProtocol/chicmoz">
        GitHub
      </ExternalAnchor>
    </div>
    <div className="footer-copy">
      © {YEAR} Aztec-Scan · open-source block explorer for Aztec
      {VERSION_STRING ? (
        <>
          {" · build "}
          <span className="footer-version">{VERSION_STRING}</span>
        </>
      ) : null}
    </div>
  </footer>
);
