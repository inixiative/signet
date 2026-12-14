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
    const release = async () => {
      await client.post('revokeRun', { bindingId: id });
    };
    const { model, runtime, effort, authentication, integrationIds } = choice;
    const binding = z
      .object({
        integrationId: z.uuid().refine((v) => integrationIds.includes(v)),
        capacityId: z.uuid(),
        model: z.literal(model),
        runtime: z.literal(runtime),
        effort: z.literal(effort),
        authentication: z.literal(authentication),
        expiresAt: z.iso.datetime().refine((v) => Date.parse(v) > Date.now() + minRemainingMs),
        gatewayPath: z.literal(runGatewayPath(id, runtime, authentication)),
      })
      .refine(
        (b) =>
          !resources ||
          resources.some((r) => r.id === b.capacityId && r.integrationId === b.integrationId),
      )
      .safeParse(envelope);
    if (!binding.success) {
      await release();
      throw new InvalidProjectRun();
    }
    return { id, runId, choice, binding: binding.data, release };
  }
  throw Error('Missing project model preferences');
}
