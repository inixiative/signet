import { z } from 'zod';
import { gitObjectIdSchema } from './github';

export const modelPreferenceSchema = z.strictObject({
  runtime: z.enum(['claude', 'codex', 'gemini']),
  authentication: z.enum(['subscription', 'api-key']),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
  integrationIds: z.array(z.uuid()).min(1).max(20),
});

export const modelPreferencesSchema = z
  .array(modelPreferenceSchema)
  .min(1)
  .max(20)
  .refine((choices) => {
    const ids = choices.flatMap((choice) => choice.integrationIds);
    return ids.length <= 20 && new Set(ids).size === ids.length;
  });

export const subscriptionPath = (runtime: string) =>
  runtime === 'gemini' ? '/api/v1/access/execute' : '/api/v1/access/releaseSubscription';

export const subscriptionOperationSchema = z.enum(['subscription.use']);
export const subscriptionOperationNames = {
  'subscription.use': 'Delegate a project task to a subscription',
} as const;

const path = z.string().min(1).max(360);
const source = z.strictObject({
  path,
  oid: gitObjectIdSchema.nullable(),
  text: z.string().max(120000),
  outline: z.boolean().optional(),
});
const snapshot = {
  evidence: z.array(source).max(160),
  documents: z.array(source).max(160),
};
const edit = z.strictObject({
  path,
  before: z.string().max(8000),
  after: z.string().max(8000),
  evidence: path,
  quote: z.string().max(500),
});

// Only job data crosses the relay. The installed agent owns the task instructions.
export const subscriptionTaskSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('oracle.reviewDocuments'), ...snapshot }),
    z.strictObject({
      kind: z.literal('oracle.verifyEdits'),
      ...snapshot,
      edits: z.array(edit).min(1).max(12),
    }),
    z.strictObject({
      kind: z.literal('oracle.mapRegions'),
      files: z
        .array(
          z.strictObject({
            path,
            anchors: z.record(z.string().regex(/^[1-9][0-9]*$/), z.string().max(120)),
          }),
        )
        .min(1)
        .max(320),
    }),
    z.strictObject({
      kind: z.literal('chorus.checkRegion'),
      region: z.string().min(1).max(96000),
      moment: z.string().min(1).max(96000),
    }),
  ])
  .refine((task) => new TextEncoder().encode(JSON.stringify(task)).length <= 250000);

export const subscriptionInputSchema = z.strictObject({
  bindingId: z.uuid(),
  task: subscriptionTaskSchema,
});
export const subscriptionContextSchema = z.strictObject({
  projectId: z.uuid(),
  model: modelPreferenceSchema.shape.model,
  effort: modelPreferenceSchema.shape.effort,
  expiresAt: z.iso.datetime(),
});
export const subscriptionResultSchema = z.strictObject({
  model: subscriptionContextSchema.shape.model,
  content: z.string().min(1).max(65536),
});
