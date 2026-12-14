// The span Core.extractApiKey reads the key from: after `/v1/` or `/api/` up to
// the next `/` or the end, also behind the external-auth prefix the controller
// strips. Matched without case, so a variant auth refuses is hidden too.
const API_KEY_SEGMENT =
  /^(\/_external-auth-[^/]*)?(\/(?:v1|api)\/).+?(?=\/|$)/i;

const redact = (path: string) => path.replace(API_KEY_SEGMENT, "$1$2<key>");

/**
 * The URL with the span auth reads an API key from, if any, replaced by
 * `<key>`, and its query and fragment by `?<query>` and `#<fragment>`.
 */
export const withoutApiKey = (url: string): string => {
  // Split first: the controller reads the path with its query, so the key span
  // and the prefix it strips can both run into the query. The first `?` or `#`
  // also ends an absolute URL's path, even when the query or fragment is empty.
  const end = url.search(/[?#]/);
  const rest = end === -1 ? "" : url.slice(end);
  // Whether there was a query or a fragment, never their text, which can hold
  // a credential.
  const markers = `${rest.startsWith("?") ? "?<query>" : ""}${rest.includes("#") ? "#<fragment>" : ""}`;
  if (!/^https?:\/\//i.test(url)) {
    return `${redact(end === -1 ? url : url.slice(0, end))}${markers}`;
  }
  // extractApiKey reads only an absolute URL's parsed path, dot segments resolved.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "<unparsable URL>";
  }
  return `${parsed.origin}${redact(parsed.pathname)}${markers}`;
};
