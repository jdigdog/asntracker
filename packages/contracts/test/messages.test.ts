import { describe, expect, it } from 'vitest';
import { MESSAGE_TYPES, MESSAGE_VERSION, makeMessage, messageTypeForQueue, parseMessage, queueStem, examples } from '../src/index';

const base = { id: 'm-1', emittedAt: '2027-01-09T17:00:00Z', campaignId: 'c' };

const samples = {
  'collect.requested': makeMessage('collect.requested', { ...base, stage: 'create', mode: 'window', reason: 'scheduled', targetIds: ['t1'] }),
  'sample.ingested': makeMessage('sample.ingested', { ...base, sampleId: 1, targetId: 't', sourceId: 's', regionId: 'r', pathId: 2 }),
  'bgp.ingested': makeMessage('bgp.ingested', { ...base, kind: 'state', prefix: '192.0.2.0/24', regionId: 'r', bgpStateId: 9 }),
  'incident.opened': makeMessage('incident.opened', { ...base, incidentId: 'i', regionId: 'r', anchorEventId: null }),
  'incident.closed': makeMessage('incident.closed', { ...base, incidentId: 'i', regionId: 'r', summary: examples.exampleSummary }),
};

describe('queue messages', () => {
  it.each(MESSAGE_TYPES)('%s round-trips through JSON and carries a version', (type) => {
    const msg = samples[type];
    expect(msg.version).toBe(MESSAGE_VERSION);
    const parsed = parseMessage(JSON.parse(JSON.stringify(msg)));
    expect(parsed).toEqual({ ok: true, message: msg });
  });

  it('rejects a missing or unknown version', () => {
    const { version: _v, ...noVersion } = samples['sample.ingested'];
    expect(parseMessage(noVersion).ok).toBe(false);
    const future = parseMessage({ ...samples['sample.ingested'], version: 2 });
    expect(future.ok).toBe(false);
    if (!future.ok) expect(future.error).toMatch(/unsupported version/);
  });

  it('rejects unknown types and malformed bodies', () => {
    expect(parseMessage({ type: 'sample.deleted', version: 1 }).ok).toBe(false);
    expect(parseMessage(null).ok).toBe(false);
    expect(parseMessage({ ...samples['sample.ingested'], sampleId: 'x' }).ok).toBe(false);
  });

  it('requires the reference matching the bgp.ingested kind', () => {
    expect(parseMessage({ ...samples['bgp.ingested'], bgpStateId: undefined }).ok).toBe(false);
    expect(parseMessage({ ...samples['bgp.ingested'], kind: 'updates', updateIds: [1, 2] }).ok).toBe(true);
  });

  it('maps queue names back to message types', () => {
    for (const t of MESSAGE_TYPES) {
      expect(messageTypeForQueue(`routemon-${queueStem(t)}-staging`)).toBe(t);
      expect(messageTypeForQueue(`routemon-${queueStem(t)}-production`)).toBe(t);
    }
    expect(messageTypeForQueue('routemon-dead-letter-staging')).toBeNull();
  });
});
