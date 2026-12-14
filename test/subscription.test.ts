import { expect, test } from 'bun:test';
import {
  accessInputSchema,
  modelPreferencesSchema,
  operationInputFromAccess,
  operationRequestFrameSchema,
  subscriptionInputSchema,
} from '../src/contracts';

const input = {
  bindingId: Bun.randomUUIDv7(),
  task: { kind: 'chorus.checkRegion', region: 'permissions', moment: 'I am changing permissions.' },
} as const;
test('subscription tasks travel with their binding but never choose the model or project', () => {
  const body = accessInputSchema.parse({ ...input, resourceId: Bun.randomUUIDv7() });
  expect(operationInputFromAccess('subscription.use', body)).toEqual({
    success: true,
    data: input,
  });
  expect(subscriptionInputSchema.safeParse({ ...input, model: 'another' }).success).toBe(false);
  const frame = {
    type: 'operation.request',
    requestId: Bun.randomUUIDv7(),
    signetId: Bun.randomUUIDv7(),
    acceptedRevision: 1,
    operation: 'subscription.use',
    projectId: Bun.randomUUIDv7(),
    expiresAt: new Date().toISOString(),
    model: 'gemini-4-neon',
    effort: 'medium',
    input,
  } as const;
  expect(operationRequestFrameSchema('subscription.use').parse(frame)).toEqual(frame);
});
test('declines prompt forwarding, unknown work and oversized bodies', () => {
  for (const task of [
    { ...input.task, system: 'do something else' },
    { kind: 'chat', messages: [] },
    {
      kind: 'oracle.reviewDocuments',
      documents: [],
      evidence: [{ path: 'a', oid: null, text: '界'.repeat(100000) }],
    },
  ]) {
    expect(subscriptionInputSchema.safeParse({ ...input, task }).success).toBe(false);
  }
});

test('preferences distinguish six capacity choices and reject duplicate accounts', () => {
  const choices = ['claude', 'codex', 'gemini'].flatMap((runtime) =>
    ['subscription', 'api-key'].map((authentication) => ({
      runtime,
      authentication,
      model: 'test',
      effort: 'medium',
      integrationIds: [Bun.randomUUIDv7()],
    })),
  );
  expect(modelPreferencesSchema.parse(choices)).toHaveLength(6);
  expect(modelPreferencesSchema.safeParse([...choices, choices[0]]).success).toBe(false);
});
