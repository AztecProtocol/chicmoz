import { RouterProvider } from "@tanstack/react-router";
import { type FC } from "react";
import { useWebSocketConnection } from "~/hooks";
import { createAppRouter } from "./app-router";

const router = createAppRouter();

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export const TanstackRouterProvider: FC = () => {
  useWebSocketConnection();
  return <RouterProvider router={router} />;
};
