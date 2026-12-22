import { describe, expect, it } from 'vitest';
import { createProviders } from './index';

describe('createProviders', () => {
  it('fills every slot, with null for providers that are not built or configured', () => {
    const providers = createProviders({});
    expect(Object.keys(providers).sort()).toEqual(['asnNames', 'bgpPoll', 'bgpStream', 'narrator', 'origins', 'probe']);
    for (const p of Object.values(providers)) expect(p).toBeNull();
  });
});

describe('createProviders with the routing-table token', () => {
  it('fills the poll and both enrichment slots, sharing one lookups instance', () => {
    const providers = createProviders({ RADAR_API_TOKEN: 'secret' });
    expect(providers.bgpPoll).not.toBeNull();
    expect(providers.origins).not.toBeNull();
    expect(providers.origins).toBe(providers.asnNames);
  });
});
