// The span Core.extractApiKey reads the key from: after `/v1/` or `/api/` up to
// the next `/` or the end (in a path with its query, the query included), also
// behind the external-auth prefix the controller strips, which can end inside
// the query. Matched without case, so a variant auth refuses is hidden too.
const API_KEY_SEGMENT =
  /^(\/_external-auth-[^/]*)?(\/(?:v1|api)\/).+?(?=\/|$)/i;

const redact = (target: string) => target.replace(API_KEY_SEGMENT, "$1$2<key>");

/** The URL with the span auth reads an API key from, if any, replaced by `<key>`. */
export const withoutApiKey = (url: string): string => {
  if (!/^https?:\/\//i.test(url)) {
    return redact(url);
  }
  // extractApiKey reads only an absolute URL's parsed path, dot segments resolved.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "<unparsable URL>";
  }
  return `${parsed.origin}${redact(parsed.pathname)}${parsed.search}${parsed.hash}`;
};
