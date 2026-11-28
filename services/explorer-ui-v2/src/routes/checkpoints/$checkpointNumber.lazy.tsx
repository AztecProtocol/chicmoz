import { createLazyFileRoute } from "@tanstack/react-router";
import { CheckpointDetailPage } from "~/pages/checkpoint-detail";

export const Route = createLazyFileRoute("/checkpoints/$checkpointNumber")({
  component: CheckpointDetailPage,
});
