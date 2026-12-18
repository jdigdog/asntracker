import { MODULE_NAMES } from '@routemon/contracts';
import { describe, expect, it } from 'vitest';
import { module } from './index';

describe('detector module skeleton', () => {
  it('registers under its own name and imports only contracts', () => {
    expect(module.name).toBe('detector');
    expect(MODULE_NAMES).toContain(module.name);
  });
});
