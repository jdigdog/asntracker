import type { WorkerModule } from '@routemon/contracts';
import { handleCreate, handleFetch } from './collect';
import { onCron } from './scheduler';

/**
 * The collector module: schedules probe rounds, creates measurements, fetches results and
 * stores them as samples. It never decides whether a path changed. Registered in src/index.ts.
 * Imports only @routemon/contracts and files in this folder.
 */
export const module: WorkerModule = {
  name: 'collector',
  onCron,
  handlers: {
    'collect.requested': async (message, ctx) => {
      if (message.stage === 'create') await handleCreate(message, ctx);
      else await handleFetch(message, ctx);
    },
  },
};
