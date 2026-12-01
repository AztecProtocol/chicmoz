import { createLazyFileRoute } from "@tanstack/react-router";
import { EpochsPage } from "~/pages/epochs";

export const Route = createLazyFileRoute("/epochs/")({
  component: EpochsPage,
});
