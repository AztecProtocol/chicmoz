import { useState } from "react";

/** The time in ms this component first rendered `key`, taken again for each new key. */
export const useFirstSeenAt = (key: string | undefined): number => {
  const [seen, setSeen] = useState(() => ({ key, at: Date.now() }));
  if (seen.key !== key) {
    const next = { key, at: Date.now() };
    setSeen(next);
    return next.at;
  }
  return seen.at;
};
