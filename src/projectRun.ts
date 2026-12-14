import { z } from 'zod';
import { type SignetClient, SignetHttpError } from './client';
import { type modelPreferenceSchema, subscriptionPath } from './subscription';

export class InvalidProjectRun extends Error {
  constructor() {
    super('Kingdom did not authorize this project run');
  }
}

export type ProjectRunPreference = z.infer<typeof modelPreferenceSchema> & {
  resources?: readonly { id: string; integrationId: string }[];
};

export const runGatewayPath = (
  id: string,
  runtime: string,
  authentication: 'subscription' | 'api-key',
) =>
  authentication === 'subscription'
    ? subscriptionPath(runtime)
    : '/api/v1/access/gateway/' + id + (runtime === 'codex' ? '/v1' : '');

/** Resolve once per operation. Only a confirmed refusal before dispatch can advance a preference. */
export async function resolveProjectRun(
  client: Pick<SignetClient, 'post'>,
  {
    projectId,
    enrollmentId,
    preferences,
    minRemainingMs = 0,
  }: {
    projectId: string;
    enrollmentId: string;
    preferences: readonly ProjectRunPreference[];
    minRemainingMs?: number;
  },
) {
  for (const [index, { resources, ...choice }] of preferences.entries()) {
    const runId = Bun.randomUUIDv7();
    const selection = {
      projectId,
      ...choice,
      ...(resources ? { capacityIds: resources.map((r) => r.id) } : {}),
    };
    let envelope: unknown;
    try {
      envelope = await client.post('resolveRun', { runId, selection });
    } catch (error) {
      if (
        index + 1 < preferences.length &&
        error instanceof SignetHttpError &&
        error.status === 503 &&
        error.refusal === 'capacity_unavailable'
      )
        continue;
      throw error;
    }
    // Only revoke a binding that belongs to this request and enrollment.
    const identity = z
      .object({
        id: z.uuid(),
        signetEnrollmentId: z.literal(enrollmentId),
        runId: z.literal(runId),
      })
      .safeParse(envelope);
    if (!identity.success) throw new InvalidProjectRun();
    const { id } = identity.data;
    const revoke = async () => {
      await client.post('revokeRun', { bindingId: id });
    };
    const { model, runtime, effort, authentication, integrationIds } = choice;
    const future = z.iso.datetime().refine((v) => Date.parse(v) > Date.now() + minRemainingMs);
    const parsed = z
      .object({
        integrationId: z.uuid().refine((v) => integrationIds.includes(v)),
        capacityId: z.uuid(),
        model: z.literal(model),
        runtime: z.literal(runtime),
        effort: z.literal(effort),
        authentication: z.literal(authentication),
        expiresAt: future,
        gatewayPath: z.literal(runGatewayPath(id, runtime, authentication)),
      })
      .refine(
        (b) =>
          !resources ||
          resources.some((r) => r.id === b.capacityId && r.integrationId === b.integrationId),
      )
      .safeParse(envelope);
    if (!parsed.success) {
      await revoke();
      throw new InvalidProjectRun();
    }
    const binding = parsed.data;
    const deadline = (expiresAt: string | null) =>
      Math.min(Date.parse(binding.expiresAt), expiresAt ? Date.parse(expiresAt) : Infinity);
    const renew = async () => {
      if (authentication !== 'api-key') throw new InvalidProjectRun();
      const token = z
        .object({ secret: z.string().regex(/^kingdom_run_[\w-]{43}$/), expiresAt: future })
        .safeParse(await client.post('renewRun', { bindingId: id }));
      if (!token.success) throw new InvalidProjectRun();
      return { secret: token.data.secret, expiresAt: deadline(token.data.expiresAt) };
    };
    const releaseSubscription = async () => {
      if (authentication !== 'subscription' || runtime === 'gemini') throw new InvalidProjectRun();
      const secret = z.string().regex(/^[^\s\0]{1,16000}$/);
      const result = z
        .object({
          bindingId: z.literal(id),
          runtime: z.literal(runtime),
          integrationId: z.literal(binding.integrationId),
          capacityId: z.literal(binding.capacityId),
          accessToken: secret,
          idToken: secret.nullish(),
          accountId: secret.nullish(),
          expiresAt: future.nullable(),
        })
        .safeParse(await client.post('releaseSubscription', { bindingId: id }));
      if (!result.success) throw new InvalidProjectRun();
      const { accessToken, idToken, accountId } = result.data;
      const expiresAt = deadline(result.data.expiresAt);
      if (runtime === 'claude') return { runtime, accessToken, expiresAt } as const;
      if (!idToken || !accountId) throw new InvalidProjectRun();
      return { runtime, accessToken, idToken, accountId, expiresAt } as const;
    };
    return { id, runId, choice, binding, revoke, renew, releaseSubscription };
  }
  throw Error('Missing project model preferences');
}
