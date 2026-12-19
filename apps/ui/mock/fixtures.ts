import { listFixtures, loadJson } from '@routemon/contracts/fixtures';
import type { ScenarioFiles } from './dataset';

/** Node only: every scenario under the contracts fixtures (fixtures/scenarios/<name>/). */
export function loadScenarioFiles(): ScenarioFiles[] {
  const names = new Set<string>();
  for (const f of listFixtures('scenarios')) {
    const parts = f.split(/[\\/]/);
    if (parts.length === 3 && parts[2] === 'scenario.json') names.add(parts[1]!);
  }
  return [...names].sort().map((name) => ({
    name,
    scenario: loadJson(`scenarios/${name}/scenario.json`),
    expectedEvents: loadJson(`scenarios/${name}/expected-events.json`),
    expectedIncidents: loadJson(`scenarios/${name}/expected-incidents.json`),
  }));
}
