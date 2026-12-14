import { QueryClientProvider } from "@tanstack/react-query";
import { type FC, type ReactNode } from "react";
import { createQueryClient } from "./query-client";

interface Props {
  children: ReactNode;
}

const queryClient = createQueryClient();

export const QueryProvider: FC<Props> = ({ children }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
