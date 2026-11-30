const STORAGE_KEY = "aztecscan:notice:v5-retired";

const listeners = new Set<() => void>();

// Keeps a dismissal for this page view when the browser blocks storage.
let dismissedThisView = false;

export const isRetiredNoticeDismissed = (): boolean => {
  if (dismissedThisView) {
    return true;
  }
  try {
    return localStorage.getItem(STORAGE_KEY) !== null;
  } catch {
    return false;
  }
};

export const dismissRetiredNotice = (): void => {
  dismissedThisView = true;
  try {
    localStorage.setItem(STORAGE_KEY, "dismissed");
  } catch {
    // Blocked storage: the notice shows again on the next load.
  }
  listeners.forEach((listener) => listener());
};

export const subscribeToRetiredNotice = (
  listener: () => void,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
