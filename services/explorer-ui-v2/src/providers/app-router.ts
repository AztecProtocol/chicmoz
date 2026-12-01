import { type RouterHistory, createRouter } from "@tanstack/react-router";
import { routeTree } from "../routeTree.gen";
import { parseSearch, stringifySearch } from "./router-search";

/** The app's router, on the browser's history unless given another. */
export const createAppRouter = (history?: RouterHistory) =>
  createRouter({
    routeTree,
    history,
    defaultPendingComponent: () => null,
    parseSearch,
    stringifySearch,
  });
