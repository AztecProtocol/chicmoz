import { Link } from "@tanstack/react-router";
import { useTheme } from "next-themes";
import {
  type FC,
  type FocusEvent,
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { searchL2Api } from "~/api";
import { ExternalAnchor } from "~/components/common/external-anchor";
import { useChainHealth } from "~/hooks/use-chain-health";
import { useMediaQuery } from "~/hooks/use-media-query";
import { usePlaceholderFits } from "~/hooks/use-placeholder-fits";
import {
  type FoldableItem,
  type ResponsiveBreakpoint,
  useResponsiveNavItems,
} from "~/hooks/use-responsive-nav-items";
import { getSingleSearchDestination } from "~/lib/search-results";
import { BrandLogo } from "./brand-logo";
import { NetworkSelector } from "./network-selector";
import { VersionSelector } from "./version-selector";

/** The nav link a page belongs to, highlighted wherever the link is shown. */
export type TopBarActive =
  | "blocks"
  | "checkpoints"
  | "epochs"
  | "txs"
  | "contracts"
  | "validators"
  | "ecosystem"
  | "l1events"
  | "governance"
  | "fee-recipients"
  | "health";

interface Props {
  active?: TopBarActive;
}

type NavGroup = "main" | "aztec" | "dev";

interface NavItem {
  key: TopBarActive | "docs";
  label: string;
  to: string;
  /** Group the item belongs to in the More-menu dropdown. */
  group: NavGroup;
  /** Opens in a new tab with href instead of router `Link`. */
  external?: boolean;
  /** Listed only while the chain pill, which links to the same page, is hidden. */
  pillTwin?: boolean;
}

const DOCS_URL = "https://docs.aztecscan.xyz/";

/**
 * The chain from block to contract; the logo links home. As the bar narrows
 * the least used links fold first: Epochs, Checkpoints, Contracts, then Txs.
 */
const PRIMARY_NAV_ITEMS: (NavItem & FoldableItem)[] = [
  {
    key: "blocks",
    label: "Blocks",
    to: "/blocks",
    group: "main",
    foldOrder: 5,
  },
  {
    key: "checkpoints",
    label: "Checkpoints",
    to: "/checkpoints",
    group: "main",
    foldOrder: 2,
  },
  {
    key: "epochs",
    label: "Epochs",
    to: "/epochs",
    group: "main",
    foldOrder: 1,
  },
  { key: "txs", label: "Txs", to: "/tx-effects", group: "main", foldOrder: 4 },
  {
    key: "contracts",
    label: "Contracts",
    to: "/contracts",
    group: "main",
    foldOrder: 3,
  },
];

const MORE_NAV_ITEMS: NavItem[] = [
  { key: "ecosystem", label: "Ecosystem", to: "/ecosystem", group: "aztec" },
  { key: "validators", label: "Validators", to: "/validators", group: "aztec" },
  {
    key: "l1events",
    label: "L1 Contract Events",
    to: "/l1/contract-events",
    group: "aztec",
  },
  {
    key: "governance",
    label: "Governance",
    to: "/governance",
    group: "aztec",
  },
  {
    key: "health",
    label: "Health",
    to: "/health",
    group: "dev",
    pillTwin: true,
  },
  {
    key: "fee-recipients",
    label: "Fee Recipients",
    to: "/fee-recipients",
    group: "dev",
  },
  {
    key: "docs",
    label: "API Docs",
    to: DOCS_URL,
    group: "dev",
    external: true,
  },
];

/**
 * Primary nav folds into the More menu as the viewport shrinks, each link at
 * its `foldOrder`. Measured with both pickers as menus and the longest chain
 * label, plus about 10 px of slack: a one-row bar keeps the search at least
 * 220 px wide, and no link comes back as the viewport narrows. Above 720 px
 * the search joins the row and above 900 px the chain pill shows; each takes
 * the room a third link had, so two links hold from 456 to 973 px.
 */
const BREAKPOINTS: ResponsiveBreakpoint[] = [
  { maxWidth: 414, visible: 0 },
  { maxWidth: 455, visible: 1 },
  { maxWidth: 973, visible: 2 },
  { maxWidth: 1084, visible: 3 },
  { maxWidth: 1178, visible: 4 },
];

/** The stylesheet's query under which the bar wraps and the search takes a row of its own below. */
const SEARCH_ROW_QUERY = "(max-width: 720px)";
/** The stylesheet's query under which the chain pill is hidden. */
const PILL_HIDDEN_QUERY = "(max-width: 900px)";

/** The search's placeholder; a box too narrow for it reads "search…". */
const SEARCH_HINT = "search number, hash or address…";

const SunIcon: FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
    <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="1.8" />
    <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <line x1="12" y1="2.5" x2="12" y2="5" />
      <line x1="12" y1="19" x2="12" y2="21.5" />
      <line x1="2.5" y1="12" x2="5" y2="12" />
      <line x1="19" y1="12" x2="21.5" y2="12" />
      <line x1="5" y1="5" x2="6.8" y2="6.8" />
      <line x1="17.2" y1="17.2" x2="19" y2="19" />
      <line x1="5" y1="19" x2="6.8" y2="17.2" />
      <line x1="17.2" y1="6.8" x2="19" y2="5" />
    </g>
  </svg>
);

const SystemIcon: FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
    <rect
      x="3"
      y="4"
      width="18"
      height="13"
      rx="2"
      stroke="currentColor"
      strokeWidth="1.8"
    />
    <line
      x1="8"
      y1="20.5"
      x2="16"
      y2="20.5"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    <line
      x1="12"
      y1="17"
      x2="12"
      y2="20.5"
      stroke="currentColor"
      strokeWidth="1.8"
    />
  </svg>
);

const MoonIcon: FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
    <path
      d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
  </svg>
);

export const TopBar: FC<Props> = ({ active }) => {
  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchHintFits = usePlaceholderFits(searchInputRef, SEARCH_HINT);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const searchOnOwnRow = useMediaQuery(SEARCH_ROW_QUERY);
  // Moving the input blurs it for a moment, which ends an input method's
  // composition, so the search stays where a composition found it.
  const [heldSearchLast, setHeldSearchLast] = useState<boolean>();
  const searchLast = heldSearchLast ?? searchOnOwnRow;
  const pillHidden = useMediaQuery(PILL_HIDDEN_QUERY);
  const { label: statusLabel, dotClass, reason: statusReason } = useChainHealth();
  const { theme, setTheme } = useTheme();

  const { primaryVisible, primaryOverflow } = useResponsiveNavItems(
    PRIMARY_NAV_ITEMS,
    BREAKPOINTS,
  );

  /** Dropdown items grouped in source order by `group`. */
  const dropdownGroups: { group: NavGroup; items: NavItem[] }[] =
    useMemo(() => {
      const all = [
        ...primaryOverflow,
        ...MORE_NAV_ITEMS.filter((i) => pillHidden || !i.pillTwin),
      ];
      const order: NavGroup[] = ["main", "aztec", "dev"];
      return order
        .map((g) => ({ group: g, items: all.filter((i) => i.group === g) }))
        .filter((entry) => entry.items.length > 0);
    }, [primaryOverflow, pillHidden]);

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const handleDocClick = (e: MouseEvent) => {
      if (
        menuRef.current &&
        e.target instanceof Node &&
        !menuRef.current.contains(e.target)
      ) {
        setMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") {
        return;
      }
      setMenuOpen(false);
      if (menuRef.current?.contains(document.activeElement)) {
        moreButtonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleDocClick);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleDocClick);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [menuOpen]);

  useEffect(() => {
    const handleSearchShortcut = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }

      const { activeElement } = document;
      const isTyping =
        activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement ||
        (activeElement instanceof HTMLElement &&
          activeElement.isContentEditable);

      if (isTyping) {
        return;
      }

      e.preventDefault();
      searchInputRef.current?.focus();
    };

    document.addEventListener("keydown", handleSearchShortcut);
    return () => {
      document.removeEventListener("keydown", handleSearchShortcut);
    };
  }, []);

  const handleSearch = async () => {
    const q = query.trim();
    if (!q) {
      // The search page says what can be searched.
      window.location.assign("/search");
      return;
    }

    try {
      const searchResults = await searchL2Api.search(q);
      const singleDestination = getSingleSearchDestination(searchResults);
      if (singleDestination) {
        window.location.assign(singleDestination.href);
        return;
      }
    } catch {
      // Let the search page own error presentation for failed searches.
    }

    window.location.assign(`/search?q=${encodeURIComponent(q)}`);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleSearch();
  };

  const moreActive = dropdownGroups
    .flatMap((g) => g.items)
    .some((i) => i.key === active);

  const currentTheme = theme ?? "system";

  // Keyboard focus leaving the open menu closes it; a click elsewhere is handled above.
  const onMenuBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (
      e.relatedTarget instanceof Node &&
      !e.currentTarget.contains(e.relatedTarget)
    ) {
      setMenuOpen(false);
    }
  };

  // On its own row the search is drawn last, so it comes last for focus too.
  // One key in both places makes React move the input rather than remount
  // it, so its focus and caret survive the move.
  const search = (
    <form key="search" className="search" onSubmit={onSubmit}>
      <span className="prompt">{"›"}</span>
      <input
        ref={searchInputRef}
        placeholder={searchHintFits ? SEARCH_HINT : "search…"}
        aria-label="Search by number, hash or address"
        spellCheck={false}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onCompositionStart={() => setHeldSearchLast(searchLast)}
        onCompositionEnd={() => setHeldSearchLast(undefined)}
      />
      <span className="hint">/</span>
    </form>
  );

  return (
    <div className="topbar">
      <Link to="/" className="brand" aria-label="Aztec-Scan home">
        <div className="brand-mark">
          <BrandLogo />
        </div>
        <div className="brand-wm">
          aztec<em>·</em>scan
        </div>
      </Link>
      <NetworkSelector />
      <VersionSelector />

      <Link
        to="/health"
        className={`chainpill ${
          dotClass === "dot"
            ? ""
            : dotClass === "dot unknown"
              ? "unknown"
            : dotClass === "dot warn"
              ? "unhealthy"
              : "down"
        }${active === "health" ? " active" : ""}`}
        title={`Open chain health · ${statusReason}`}
      >
        <span className={`dot pulse`} />
        <span>{statusLabel}</span>
      </Link>

      {!searchLast && search}

      {primaryVisible.length > 0 && (
        <nav className="topnav">
          {primaryVisible.map((item) => (
            <Link
              key={item.key}
              to={item.to}
              className={active === item.key ? "active" : ""}
            >
              {item.label}
            </Link>
          ))}
        </nav>
      )}

      <div className="more-menu" ref={menuRef} onBlur={onMenuBlur}>
        <button
          ref={moreButtonRef}
          type="button"
          className={`more-btn${moreActive ? " active" : ""}${
            menuOpen ? " on" : ""
          }`}
          aria-label="More navigation"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <span className="burger">
            <span />
            <span />
            <span />
          </span>
        </button>
        {menuOpen && (
          <div className="more-dropdown" id={menuId}>
            {dropdownGroups.map((section) => (
              <ul className="dd-section" key={section.group}>
                {section.items.map((item) => (
                  <li key={item.key}>
                    {item.external ? (
                      <ExternalAnchor
                        href={item.to}
                        className="dd-link external"
                        onClick={() => setMenuOpen(false)}
                      >
                        {item.label}
                      </ExternalAnchor>
                    ) : (
                      <Link
                        to={item.to}
                        className={`dd-link${
                          active === item.key ? " active" : ""
                        }`}
                        onClick={() => setMenuOpen(false)}
                      >
                        {item.label}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            ))}

            <div className="dd-section" role="group" aria-label="Theme">
              <button
                type="button"
                aria-pressed={currentTheme === "light"}
                className={`dd-theme-btn${
                  currentTheme === "light" ? " active" : ""
                }`}
                onClick={() => setTheme("light")}
              >
                <SunIcon />
                <span>Light</span>
              </button>
              <button
                type="button"
                aria-pressed={currentTheme === "dark"}
                className={`dd-theme-btn${
                  currentTheme === "dark" ? " active" : ""
                }`}
                onClick={() => setTheme("dark")}
              >
                <MoonIcon />
                <span>Dark</span>
              </button>
              <button
                type="button"
                aria-pressed={currentTheme === "system"}
                className={`dd-theme-btn${
                  currentTheme === "system" ? " active" : ""
                }`}
                onClick={() => setTheme("system")}
              >
                <SystemIcon />
                <span>System</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {searchLast && search}
    </div>
  );
};
