import type { TestProject } from 'vitest/node';
import { loadScenarioFiles } from '../mock/fixtures';

/** Loads the fixture scenarios in Node (the DOM test environment replaces URL). */
export default function setup(project: TestProject) {
  project.provide('scenarios', loadScenarioFiles());
}

declare module 'vitest' {
  export interface ProvidedContext {
    scenarios: import('../mock/dataset').ScenarioFiles[];
  }
}
