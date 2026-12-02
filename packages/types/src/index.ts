export * from "./api/index.js";
export * from "./aztec/index.js";
export * from "./config.js";
export * from "./ethereum/index.js";
export * from "./events.js";
export * from "./general.js";
export * from "./network-ids.js";

/** A `JSON.stringify` replacer that writes a bigint as its decimal string. */
export const jsonReplacer = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? value.toString() : value;

// TODO: move this to some appropriate place
export const jsonStringify = (param: unknown): string => {
  return JSON.stringify(param, jsonReplacer);
};
