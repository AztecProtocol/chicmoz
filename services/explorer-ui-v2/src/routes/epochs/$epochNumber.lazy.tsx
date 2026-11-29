import { createLazyFileRoute } from "@tanstack/react-router";
import { EpochDetailPage } from "~/pages/epoch-detail";

export const Route = createLazyFileRoute("/epochs/$epochNumber")({
  component: EpochDetailPage,
});
