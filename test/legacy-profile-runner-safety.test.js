import assert from 'node:assert/strict';
import test from 'node:test';
import { runLegacyProfileCli as runIntegration } from '../scripts/dsh-integration-runner.mjs';
import { runLegacyProfileCli as runRootOwner } from '../scripts/dsh-root-owner-runner.mjs';

for (const [name, run] of [['integration', runIntegration], ['root-owner', runRootOwner]]) {
  test(`${name} legacy profile runner refuses default invocation without spawning`, async () => {
    let spawnCalls = 0;
    const result = await run({ argv: [], spawnWorker: () => { spawnCalls++; throw new Error('must not spawn'); } });
    assert.equal(result.status, 2);
    assert.match(result.message, /explicit --run-profile authorization/u);
    assert.equal(spawnCalls, 0);
  });

  test(`${name} legacy profile runner refuses malformed authorization without spawning`, async () => {
    let spawnCalls = 0;
    const result = await run({ argv: ['--run-profile', '--unexpected'], spawnWorker: () => { spawnCalls++; throw new Error('must not spawn'); } });
    assert.equal(result.status, 2);
    assert.equal(spawnCalls, 0);
  });
}
