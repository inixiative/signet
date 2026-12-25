import { z } from 'zod';

/**
 * The refusals every relayed operation has, because the socket answers them itself: a request it
 * could not read (`invalid_request`) and an error inside the host, or no handler (`failed`). The
 * server records both as `failed`.
 */
export const relayedOperationCommonRefusals = ['invalid_request', 'failed'] as const;
export type RelayedOperationCommonRefusal = (typeof relayedOperationCommonRefusals)[number];

/** One relayed operation's wire contract: input, flat context fields, result, refusals, timeout. */
export type RelayedOperationDefinition<
  I extends z.ZodObject = z.ZodObject,
  C extends z.ZodObject = z.ZodObject,
  R extends z.ZodType = z.ZodType,
  F extends z.ZodEnum<Record<string, string>> = z.ZodEnum<Record<string, string>>,
> = {
  input: I;
  context: C;
  result: R;
  refusals: F;
  deniedRefusals: readonly z.infer<F>[];
  timeoutMs: number;
};

/** A provider's or installation's catalog of relayed operations, keyed by operation name. */
export type RelayedOperationCatalog = Record<string, RelayedOperationDefinition>;

export type RelayedOperationInput<D extends RelayedOperationDefinition> = z.infer<D['input']>;
export type RelayedOperationContext<D extends RelayedOperationDefinition> = z.infer<D['context']>;
export type RelayedOperationResult<D extends RelayedOperationDefinition> = z.infer<D['result']>;
export type RelayedOperationRefusalCode<D extends RelayedOperationDefinition> = z.infer<
  D['refusals']
>;

export type RelayedOperationOutcome<D extends RelayedOperationDefinition> =
  | { ok: true; result: RelayedOperationResult<D> }
  | { ok: false; refusal: RelayedOperationRefusalCode<D>; message?: string };

export type OperationRequestFrame<O extends string, D extends RelayedOperationDefinition> = {
  type: 'operation.request';
  /** The `AccessExecution` id: one per admitted call, and the id the answer carries back. */
  requestId: string;
  signetId: string;
  /** The Signet revision the authorizing server admitted the call under. */
  acceptedRevision: number;
  operation: O;
  input: RelayedOperationInput<D>;
} & RelayedOperationContext<D>;

export type OperationResponseFrame<D extends RelayedOperationDefinition> = {
  action: 'operation.response';
  requestId: string;
  outcome: RelayedOperationOutcome<D>;
};

/** Outcome schema for one relayed operation (`{ ok: true, result }` or `{ ok: false, refusal, message? }`). */
export const operationOutcomeSchema = <R extends z.ZodType, C extends z.ZodType<string>>(
  result: R,
  refusal: C,
) =>
  z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), result }),
    z.strictObject({
      ok: z.literal(false),
      refusal,
      message: z.string().max(500).optional(),
    }),
  ]);

/**
 * Server → host over the Installation socket: one admitted call of a relayed operation, keyed by
 * `type` as every server → host frame is. Flat: the common fields, the operation's context fields,
 * the operation and its input. The host trusts it (the server's admission is the membership check) and
 * answers with `operation.response` carrying the same `requestId`.
 */
export const operationRequestFrameSchema = <O extends string, D extends RelayedOperationDefinition>(
  operation: O,
  definition: D,
): z.ZodType<OperationRequestFrame<O, D>> =>
  z.strictObject({
    type: z.literal('operation.request'),
    requestId: z.uuid(),
    signetId: z.uuid(),
    acceptedRevision: z.number().int().min(1),
    ...definition.context.shape,
    operation: z.literal(operation),
    input: definition.input,
  }) as unknown as z.ZodType<OperationRequestFrame<O, D>>;

/**
 * Host → server: the answer to one `operation.request`, keyed by `action` as every host → server
 * frame is, read by the operation that was asked.
 */
export const operationResponseFrameSchema = <D extends RelayedOperationDefinition>(
  definition: D,
): z.ZodType<OperationResponseFrame<D>> =>
  z.strictObject({
    action: z.literal('operation.response'),
    requestId: z.uuid(),
    outcome: operationOutcomeSchema(definition.result, definition.refusals),
  }) as unknown as z.ZodType<OperationResponseFrame<D>>;

/** The response envelope before the server knows which request it answers. */
export const operationResponseEnvelopeSchema = z.strictObject({
  action: z.literal('operation.response'),
  requestId: z.uuid(),
  outcome: operationOutcomeSchema(z.unknown(), z.string().min(1).max(80)),
});
export type OperationResponseEnvelope = z.infer<typeof operationResponseEnvelopeSchema>;

/** A host's answer to a relayed operation: its result. */
export const relayedOperationResult = <R>(result: R) => ({ ok: true as const, result });

/** A host's refusal of a relayed operation, its message cut to 500 characters. */
export const relayedOperationRefusal = <C extends string>(refusal: C, message?: string) => ({
  ok: false as const,
  refusal,
  ...(message ? { message: message.slice(0, 500) } : {}),
});

/**
 * The host's handler for one relayed operation, typed by what the server relays and what it reads back.
 * A handler that throws, or answers with something the contract doesn't allow, is answered `failed`.
 */
export type RelayedOperationHandler<O extends string, D extends RelayedOperationDefinition> = (
  frame: OperationRequestFrame<O, D>,
) => RelayedOperationOutcome<D> | Promise<RelayedOperationOutcome<D>>;

export type RelayedOperationHandlers<Catalog extends RelayedOperationCatalog> = Partial<{
  [O in keyof Catalog & string]: RelayedOperationHandler<O, Catalog[O]>;
}>;

/**
 * Sends the validated `operation.response` frame for the current request, on the next connection when
 * the one that asked is gone; false if invalid or dropped.
 */
export type RelayedOperationResponder = (
  outcome: { ok: true; result: unknown } | { ok: false; refusal: string; message?: string },
) => boolean;

/** One relayed operation bound for `InstallationSocket`: wire schemas plus optional host handler. */
export type BoundRelayedOperation = {
  requestSchema: z.ZodType;
  responseSchema: z.ZodType;
  handle?: (frame: unknown, respond: RelayedOperationResponder) => void | Promise<void>;
};

export type BoundRelayedOperations = Record<string, BoundRelayedOperation>;

/** Bind a catalog of relayed operations to host handlers for `InstallationSocket`. */
export const makeRelayedOperations = <Catalog extends RelayedOperationCatalog>(
  catalog: Catalog,
  handlers: RelayedOperationHandlers<Catalog> = {},
): BoundRelayedOperations =>
  Object.fromEntries(
    Object.entries(catalog).map(([operation, definition]) => {
      const handler = handlers[operation as keyof Catalog & string];
      const bound: BoundRelayedOperation = {
        requestSchema: operationRequestFrameSchema(operation, definition),
        responseSchema: operationResponseFrameSchema(definition),
        ...(handler
          ? {
              handle: async (frame, respond) => {
                respond(
                  await handler(
                    frame as OperationRequestFrame<
                      keyof Catalog & string,
                      Catalog[keyof Catalog & string]
                    >,
                  ),
                );
              },
            }
          : {}),
      };
      return [operation, bound];
    }),
  );
