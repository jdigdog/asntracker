import { describe, expect, it } from 'vitest';
import { createProviders } from './index';

describe('createProviders', () => {
  it('fills every slot, with null for providers that are not built or configured', () => {
    const providers = createProviders({});
    expect(Object.keys(providers).sort()).toEqual(['asnNames', 'bgpPoll', 'bgpStream', 'narrator', 'origins', 'probe']);
    for (const p of Object.values(providers)) expect(p).toBeNull();
  });
});
