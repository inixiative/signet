import { expect, it } from 'bun:test';
import { SignetHttpError } from '../src/client';
import { resolveProjectRun } from '../src/projectRun';

const id = Bun.randomUUIDv7(),
  enrollmentId = Bun.randomUUIDv7(),
  projectId = Bun.randomUUIDv7(),
  integrationId = Bun.randomUUIDv7(),
  capacityId = Bun.randomUUIDv7();
const choice = {
  runtime: 'codex',
  model: 'm',
  effort: 'medium',
  authentication: 'api-key',
  integrationIds: [integrationId],
} as const;
const preference = { ...choice, integrationIds: [integrationId] };
const request = {
  projectId,
  enrollmentId,
  preferences: [preference, { ...preference, model: 'm2' }],
};
const harness = (changes: object = {}, firstError?: Error) => {
  const calls: string[] = [];
  const post = async (action: string, body: unknown) => {
    calls.push(action);
    if (action === 'revokeRun') {
      expect(body).toEqual({ bindingId: id });
      return {};
    }
    if (firstError && calls.length === 1) throw firstError;
    const { runId, selection } = body as { runId: string; selection: typeof preference };
    return {
      ...selection,
      id,
      runId,
      signetEnrollmentId: enrollmentId,
      capacityId,
      integrationId,
      gatewayPath: '/api/v1/access/gateway/' + id + '/v1',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      ...changes,
    };
  };
  return { post, calls };
};
it('only an explicit pre-dispatch refusal advances to the next choice', async () => {
  const client = harness({}, new SignetHttpError(503, undefined, 'capacity_unavailable'));
  const run = await resolveProjectRun(client, request);
  expect(run.choice.model).toBe('m2');
  await run.release();
  expect(client.calls).toEqual(['resolveRun', 'resolveRun', 'revokeRun']);
  for (const failure of [new SignetHttpError(503), new Error('dropped')]) {
    const broken = harness({}, failure);
    await expect(resolveProjectRun(broken, request)).rejects.toThrow();
    expect(broken.calls).toEqual(['resolveRun']);
  }
});
it('refuses a foreign run without revoking it, and revokes a known run on a mismatched binding', async () => {
  for (const changes of [
    { runId: Bun.randomUUIDv7() },
    { signetEnrollmentId: Bun.randomUUIDv7() },
  ]) {
    const client = harness(changes);
    await expect(resolveProjectRun(client, request)).rejects.toThrow();
    expect(client.calls).toEqual(['resolveRun']);
  }
  for (const changes of [
    { model: 'other' },
    { gatewayPath: '/wrong' },
    { integrationId: Bun.randomUUIDv7() },
    { expiresAt: new Date().toISOString() },
  ]) {
    const client = harness(changes);
    await expect(resolveProjectRun(client, request)).rejects.toThrow();
    expect(client.calls).toEqual(['resolveRun', 'revokeRun']);
  }
});
