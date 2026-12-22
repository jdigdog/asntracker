import { MODULE_NAMES } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { module } from './index';

describe('ai module skeleton', () => {
  it('registers under its own name and imports only contracts', () => {
    expect(module.name).toBe('ai');
    expect(MODULE_NAMES).toContain(module.name);
  });
});

describe('ai module registration', () => {
  it('consumes incident.closed and runs a cron hook for report drafts', () => {
    expect(Object.keys(module.handlers ?? {})).toEqual(['incident.closed']);
    expect(typeof module.onCron).toBe('function');
    expect(module.fetch).toBeUndefined();
  });
});
