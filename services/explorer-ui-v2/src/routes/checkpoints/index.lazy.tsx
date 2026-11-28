import { createLazyFileRoute } from "@tanstack/react-router";
import { CheckpointsPage } from "~/pages/checkpoints";

export const Route = createLazyFileRoute("/checkpoints/")({
  component: CheckpointsPage,
});
