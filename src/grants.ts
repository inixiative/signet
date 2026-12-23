import { validateRule } from '@inixiative/json-rules';
import { z } from 'zod';
import { lensNarrowingSchema } from './lens';
import { operationPickSchema, resolvedOperationsSchema } from './operations';

/**
 * What a Signet revision grants, one row per resource. False polymorphism on
 * `resourceModel`: an `IntegrationResource` row carries its operations (`full`, or the leaves its
 * picks resolved to) and its lens; a `Project` row names a project
 * the Signet may be used in, and nothing else.
 */
export const grantResourceModelSchema = z.enum(['IntegrationResource', 'Project']);
export type GrantResourceModel = z.infer<typeof grantResourceModelSchema>;

/** The most characters a `where` may take as JSON. */
export const grantWhereLimit = 16_000;

/** Whether a condition holds, at any depth, an `all` or `any` that is empty or lists a bare `true` or `false`. */
const hasVacuousGroup = (condition: unknown): boolean => {
  if (typeof condition === 'boolean') return true;
  if (typeof condition !== 'object' || condition === null) return false;
  const { all, any } = condition as { all?: unknown; any?: unknown };
  return [all, any].some(
    (group) => Array.isArray(group) && (group.length === 0 || group.some(hasVacuousGroup)),
  );
};

/**
 * A where as a party asks for it: a positive json-rules condition over the incoming call (its input
 * fields), what may go in. It only narrows: json-rules `validateRule` under `positive` refuses a
 * malformed condition and one that could hold on a missing value, and an `all` or `any` that is
 * empty or lists a bare `true` or `false` (it admits everything, or nothing) is refused at any
 * depth. A negated operator passes only as a guarded exclusion, and is allowed in a lens,
 * which decides no permission. The size cap is an ask's only: a stored where grows as it is passed
 * on (`storedWhereSchema`). The lens says what comes out.
 */
export const grantWhereSchema = z.record(z.string(), z.unknown()).superRefine((where, context) => {
  if (hasVacuousGroup(where))
    context.addIssue({
      code: 'custom',
      message: 'A where has no empty all or any, and no bare true or false',
    });
  if (JSON.stringify(where).length > grantWhereLimit) {
    context.addIssue({
      code: 'custom',
      message: `A where takes at most ${grantWhereLimit} characters as JSON`,
    });
    return;
  }
  for (const issue of validateRule(where, { positive: 'guardedExclusions' }).errors)
    context.addIssue({
      code: 'custom',
      message: `A where is a positive json-rules condition: ${issue.path} ${issue.message}`,
    });
});

/**
 * A where as the authorizing server stores and shows it: read as it is, whatever its size. The server checked it when
 * it was asked, and a holder must never lose its own grant row over a condition it can't act on.
 */
export const storedWhereSchema = z.record(z.string(), z.unknown());

const grantedShape = {
  /** Everything the resource offers, now and as its catalog grows. */
  full: z.boolean(),
  /** The resolved leaves; absent when `full`. */
  operations: resolvedOperationsSchema.optional(),
  /** This row's own narrowing of the kind's operations lens; absent reads every branch of it. */
  lens: lensNarrowingSchema.optional(),
  /**
   * What may go in: the condition this row's calls must meet, whole. The server checks it at
   * admission; a holder never gates on it. It names no other Signet and no path.
   */
  where: storedWhereSchema.optional(),
};
const integrationResourceShape = {
  resourceModel: z.literal('IntegrationResource'),
  integrationResourceId: z.uuid(),
  ...grantedShape,
};
/**
 * A row over a scope, not one resource: every resource of `kind` on the integration, now and later,
 * or with `projectId` only those in that Project. Which scope a row names is what was
 * granted, never something a reader may assume.
 */
const integrationScopeShape = {
  resourceModel: z.literal('Integration'),
  integrationId: z.uuid(),
  kind: z.string().min(1).max(80),
  projectId: z.uuid().optional(),
  ...grantedShape,
};
const fullOrOperations = (
  row: { full: boolean; operations?: string[] },
  context: z.RefinementCtx,
) => {
  if (row.full && row.operations !== undefined)
    context.addIssue({
      code: 'custom',
      path: ['operations'],
      message: 'A full grant lists no operations',
    });
  if (!row.full && row.operations === undefined)
    context.addIssue({
      code: 'custom',
      path: ['operations'],
      message: 'A grant that is not full lists its operations',
    });
};

export const integrationResourceGrantSchema = z
  .strictObject(integrationResourceShape)
  .superRefine(fullOrOperations);
export const integrationScopeGrantSchema = z
  .strictObject(integrationScopeShape)
  .superRefine(fullOrOperations);
export const projectGrantSchema = z.strictObject({
  resourceModel: z.literal('Project'),
  projectId: z.uuid(),
});
/** One stored grant row, as the authorizing server writes it on a revision. */
export const grantResourceSchema = z.discriminatedUnion('resourceModel', [
  integrationResourceGrantSchema,
  integrationScopeGrantSchema,
  projectGrantSchema,
]);
export type GrantResource = z.infer<typeof grantResourceSchema>;
export type IntegrationResourceGrant = z.infer<typeof integrationResourceGrantSchema>;
export type IntegrationScopeGrant = z.infer<typeof integrationScopeGrantSchema>;
export type ProjectGrant = z.infer<typeof projectGrantSchema>;

/**
 * A grant as a holder reads it: the stored row, plus the resource's `kind`, the `integrationId`
 * of the integration the resource is on, and that integration's catalog `provider` when it has one
 * (a holder who is not in the integration's owner cannot read the integration, and still needs to
 * know what it was granted). `externalId`, the provider's own id for the resource, is
 * sent only where the holder acts by it; the server keeps every other provider id to itself. A Signet reaches resources on any number of integrations, so each row names
 * its own. `id` is the row's own id, which a request to remove it names. Read paths stay loose (a
 * field a newer server adds is dropped, not fatal).
 */
const heldRow = { id: z.uuid() };
const heldProvider = { provider: z.string().min(1).max(80).optional() };
export const signetGrantSchema = z.discriminatedUnion('resourceModel', [
  z
    .object({
      ...heldRow,
      ...integrationResourceShape,
      kind: z.string().min(1).max(80),
      externalId: z.string().min(1).max(256).optional(),
      integrationId: z.uuid(),
      ...heldProvider,
    })
    .superRefine(fullOrOperations),
  z.object({ ...heldRow, ...integrationScopeShape, ...heldProvider }).superRefine(fullOrOperations),
  z.object({ ...heldRow, ...projectGrantSchema.shape }),
]);
export type SignetGrant = z.infer<typeof signetGrantSchema>;

/** What a party asks for on one resource: `full` or picks, and a narrowing of the kind's lens. */
const askedOperations = {
  operations: operationPickSchema,
  lens: lensNarrowingSchema.optional(),
  where: grantWhereSchema.optional(),
};
/** A resource asked for by id, or a scope: every resource of a kind on an integration. */
export const signetResourceSchema = z.discriminatedUnion('resourceModel', [
  z.strictObject({
    resourceModel: z.literal('IntegrationResource'),
    integrationResourceId: z.uuid(),
    ...askedOperations,
  }),
  z.strictObject({
    resourceModel: z.literal('Integration'),
    integrationId: z.uuid(),
    resourceKind: z.string().min(1).max(80),
    projectId: z.uuid().optional(),
    ...askedOperations,
  }),
  projectGrantSchema,
]);
export type SignetResource = z.infer<typeof signetResourceSchema>;

const askedByKind = {
  resourceKind: z.string().min(1).max(80),
  resourceName: z.string().trim().min(1).max(120).optional(),
  ...askedOperations,
};
/**
 * A resource an Installation asks for by kind, and optionally name, while it registers: the
 * integration it will become does not exist yet, so the kind alone names the resource. The server
 * resolves it to the resource's id before anyone reviews it.
 */
export const registeredResourceKindSchema = z.strictObject(askedByKind);
/**
 * A resource asked for by kind on an existing integration, when the asker does not know its id.
 * `externalId` names one resource of that kind; without it the ask reaches every resource of the
 * kind on the integration. The server resolves the ask to resource ids before anyone reviews it.
 */
export const requestedResourceKindSchema = z.strictObject({
  ...askedByKind,
  integrationId: z.uuid(),
  externalId: z.string().min(1).max(256).optional(),
});
/** What a registering Installation may ask for: resources by id or by kind. */
export const registeredResourceSchema = z.union([
  signetResourceSchema,
  registeredResourceKindSchema,
]);
/** What a party may ask for: resources by id, or by kind on a named integration. */
export const requestedResourceSchema = z.union([signetResourceSchema, requestedResourceKindSchema]);
export type RegisteredResource = z.input<typeof registeredResourceSchema>;
export type RequestedResource = z.input<typeof requestedResourceSchema>;
