import type { WorkerModule } from '@routemon/contracts';

/**
 * The detector module. Owned by its agent; see .claude/agents/. Registered in src/index.ts.
 * Import only from @routemon/contracts (and files inside this folder).
 */
export const module: WorkerModule = {
  name: 'detector',
};
