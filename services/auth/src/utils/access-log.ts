import { type Request } from "express";
import morgan, { type StreamOptions } from "morgan";
import { withoutApiKey } from "./without-api-key.js";

morgan.token("url-without-api-key", (req: Request) =>
  withoutApiKey(req.originalUrl),
);

/**
 * morgan's "common" format, with the URL's API key segment, query and fragment
 * replaced, and `-` for the user, which morgan would decode from a Basic
 * `Authorization` header; written to `stream`, stdout by default.
 */
export const createAccessLog = (stream?: StreamOptions) =>
  morgan(
    ':remote-addr - - [:date[clf]] ":method :url-without-api-key HTTP/:http-version" :status :res[content-length]',
    { stream },
  );
