import { type StackInfo, harnessGlobalSetup } from "@chicmoz/test-harness";
import { type TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    harnessStack: StackInfo;
  }
}

const harness = harnessGlobalSetup();

export const setup = async (project: TestProject) => {
  project.provide("harnessStack", await harness.start());
};

export const teardown = harness.stop;
