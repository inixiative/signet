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
  await run.revoke();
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
it('checks capacity pairs, service lifetime and the final explicit refusal', async () => {
  const client = harness();
  await expect(
    resolveProjectRun(client, {
      ...request,
      preferences: [{ ...preference, resources: [{ id: Bun.randomUUIDv7(), integrationId }] }],
    }),
  ).rejects.toThrow();
  await expect(resolveProjectRun(client, { ...request, minRemainingMs: 90000 })).rejects.toThrow();
  expect(client.calls).toEqual(['resolveRun', 'revokeRun', 'resolveRun', 'revokeRun']);
  const failure = new SignetHttpError(503, undefined, 'capacity_unavailable');
  await expect(
    resolveProjectRun(harness({}, failure), { ...request, preferences: [preference] }),
  ).rejects.toThrow(failure);
});
it('checks the released credential against its binding and caps renewed access at the binding expiry', async () => {
  const { post } = harness();
  const short = new Date(Date.now() + 30000).toISOString();
  const api = await resolveProjectRun(
    {
      post: async (action, body) =>
        action === 'renewRun'
          ? { secret: 'kingdom_run_' + 'x'.repeat(43), expiresAt: short }
          : post(action, body),
    },
    request,
  );
  expect((await api.renew()).expiresAt).toBe(Date.parse(short));
  const subscription = harness({ gatewayPath: '/api/v1/access/releaseSubscription' });
  const account = { ...preference, authentication: 'subscription' as const };
  const identity = {
    bindingId: id,
    capacityId,
    integrationId,
    runtime: 'codex',
    accessToken: 'access',
    idToken: 'identity',
    accountId: 'account',
    expiresAt: null,
  };
  const client = {
    post: async (action: string, body: unknown) =>
      action === 'releaseSubscription' ? identity : subscription.post(action, body),
  };
  const run = await resolveProjectRun(client, { ...request, preferences: [account] });
  expect((await run.releaseSubscription()).expiresAt).toBe(Date.parse(run.binding.expiresAt));
  identity.integrationId = Bun.randomUUIDv7();
  await expect(run.releaseSubscription()).rejects.toThrow();
});
