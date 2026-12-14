import { type Logger } from "@chicmoz-pkg/logger-server";
import { describe, expect, it } from "vitest";
import { Core } from "../core.js";
import { type DB } from "../database/db.js";
import { type RateLimitDb } from "../database/rate-limit.js";
import { withoutApiKey } from "./without-api-key.js";

// extractApiKey touches none of the dependencies.
const core = new Core({
  logger: {} as Logger,
  db: {} as DB,
  rateLimitDb: {} as RateLimitDb,
});

describe("withoutApiKey", () => {
  it.each([
    ["/v1/KEYTEXT/l2/blocks", "/v1/<key>/l2/blocks"],
    ["/api/KEYTEXT", "/api/<key>"],
    ["/v1//KEYTEXT/l2", "/v1/<key>/l2"],
    ["/v1/KEYTEXT?next=/l2", "/v1/<key>?<query>"],
    ["/v1/KEYTEXT?api_key=KEYTEXT", "/v1/<key>?<query>"],
    ["/v1/KEYTEXT/l2?api_key=KEYTEXT", "/v1/<key>/l2?<query>"],
    [
      "/_external-auth-check/l2/blocks?api_key=KEYTEXT",
      "/_external-auth-check/l2/blocks?<query>",
    ],
    ["/l2/blocks?from=1#KEYTEXT", "/l2/blocks?<query>#<fragment>"],
    ["/l2/blocks#KEYTEXT?api_key=KEYTEXT", "/l2/blocks#<fragment>"],
    [
      "/_external-auth-check/v1/KEYTEXT/l2",
      "/_external-auth-check/v1/<key>/l2",
    ],
    [
      "/_external-auth-check?api_key=KEYTEXT&next=/api/KEYTEXT",
      "/_external-auth-check?<query>",
    ],
    ["/_external-auth-/api/KEYTEXT/", "/_external-auth-/api/<key>/"],
    ["/V1/KEYTEXT/l2", "/V1/<key>/l2"],
    ["https://example.test/v1/KEYTEXT/l2", "https://example.test/v1/<key>/l2"],
    [
      "http://example.test/_external-auth-check/api/KEYTEXT?next=/l2",
      "http://example.test/_external-auth-check/api/<key>?<query>",
    ],
    [
      "https://example.test/l2/blocks?api_key=KEYTEXT#KEYTEXT",
      "https://example.test/l2/blocks?<query>#<fragment>",
    ],
    ["/l2/blocks?#", "/l2/blocks?<query>#<fragment>"],
    [
      "https://example.test/l2/blocks?#",
      "https://example.test/l2/blocks?<query>#<fragment>",
    ],
    [
      "https://example.test/unused/../v1/KEYTEXT/l2",
      "https://example.test/v1/<key>/l2",
    ],
    [
      "https://example.test/unused/%2e%2e/v1/KEYTEXT/l2",
      "https://example.test/v1/<key>/l2",
    ],
    ["http://[KEYTEXT/v1/l2", "<unparsable URL>"],
    ["/health", "/health"],
    ["/_external-auth-check/l2/blocks", "/_external-auth-check/l2/blocks"],
  ])("%s", (url, logged) => {
    expect(withoutApiKey(url)).toBe(logged);
  });

  it.each([
    "/v1/KEYTEXT/l2/blocks",
    "/api/KEYTEXT",
    "https://example.test/v1/KEYTEXT/l2",
    "http://example.test/api/KEYTEXT?from=1",
    "https://example.test/unused/../v1/KEYTEXT/l2",
  ])("leaves none of the key extractApiKey reads from %s", (url) => {
    const [found, apiKey] = core.extractApiKey(url);
    expect(found).toBe(true);
    expect(withoutApiKey(url)).not.toContain(String(apiKey));
  });
});
