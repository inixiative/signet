# @inixiative/signet

> One of the [inixiative](https://www.inixiative.com) building blocks. Stop rediscovering what you need to build. See [all the projects](https://github.com/inixiative).

**TypeScript protocol for Signets: revocable, device-bound grants carrying dotted operation scopes, positive input filters, monotonically narrowing data lenses, DPoP proofs, relayed operations, and live event streams.**

The package ships no integration-provider catalogs and no database layer, and every call carries a per-request DPoP proof instead of a replayable bearer token. MIT licensed.

[Grants and lenses](./docs/GRANTS.md) | [Installations and clients](./docs/INSTALLATIONS.md) | [Relayed operations](./docs/OPERATIONS.md) | [Event streams](./docs/EVENTS.md) | [Verb catalog](./docs/VERBS.md)

## Four layers of a Signet

A Signet is a revocable grant of authority issued by an owner to a holder (a person, an agent, or a paired host installation) and checked on every call. Each layer has one job:

| Layer | What it enforces |
| --- | --- |
| Operations | Which dotted catalog leaves (`commits.read`, `commits.*`, or `full`) a grant allows, with monotonic subset checks down delegation chains. |
| Input admission (`where`) | Positive `@inixiative/json-rules` predicates checked on call inputs before execution. Empty groups are refused, and so are negated operators, except a `notEquals` or `notIn` of literal values [guarded by an `exists`](docs/GRANTS.md). |
| Outgoing data lens | Filters returned rows and hides fields; each delegation can only narrow further. |
| Presentation and transport | Per-request ES256 DPoP proofs (RFC 9449), private `0600`/`0700` credential files, outbound WebSocket operation relay, paced event/data streams, and viewer forwarding. |

Provider-specific operation catalogs stay outside `@inixiative/signet`, and authorization policy (who may grant, approve, or invoke a Signet) lives on your server, for example with [`@inixiative/permissions`](https://github.com/inixiative/permissions).

## Install

```bash
bun add @inixiative/signet @inixiative/json-rules zod
# or
npm install @inixiative/signet @inixiative/json-rules zod
```

- **Peer dependencies:** `@inixiative/json-rules` (`^4.15.3`) and `zod` (`^4.3.6`).
- **Direct dependencies (installed automatically):** `@inixiative/field-map` (`^0.2.0`) and `jose` (`^6.2.3`).
- **Runtime and subpath exports:** ships TypeScript source (`src/index.ts`) targeting Bun (`>=1.4.4`). Import `@inixiative/signet` for the full surface, `@inixiative/signet/contracts` for wire schemas, grants, operations, lenses, events, and relay frames (no filesystem or crypto client code), or `@inixiative/signet/proof` for DPoP signing, verification, and RFC 7638 thumbprints alone.

## Operation picks and monotonic scope narrowing

Coarse OAuth scopes (such as GitHub's `repo`) cannot isolate individual operations or prove that a delegated sub-grant stays within its parent's bounds when a provider adds new endpoints.

In `@inixiative/signet`, every resource kind exposes a flat list of dotted operation leaves. Consider a code-hosting integration (`repository` resource kind) where Alice grants a team service `commits.*` and `pulls.read`, then delegates a narrower sub-grant to an automation agent (`Triage Bot`) limited to `commits.read`:

```ts
import { narrowsOperations, operationTree, permitsOperation, resolveOperationPicks } from '@inixiative/signet';

const catalog = [
  'commits.read',
  'commits.create',
  'pulls.read',
  'events.pull_request.opened',
] as const;

const teamScope = resolveOperationPicks(catalog, { picks: ['commits.*', 'pulls.read'] });
// { full: false, operations: ['commits.read', 'commits.create', 'pulls.read'] }

const botScope = resolveOperationPicks(catalog, { picks: ['commits.read'] });
// { full: false, operations: ['commits.read'] }

narrowsOperations(botScope, teamScope); // true
narrowsOperations({ full: true }, teamScope); // false: full grows with future catalog additions
permitsOperation(botScope, 'commits.create'); // false

const tree = operationTree(catalog);
// Nested OperationNode[] with { key, segment, leaf, pick, groupPick?, children } for grant UIs
```

- **Frozen leaves vs. live `full`:** `resolveOperationPicks` resolves `{ picks: ['commits.*'] }` to the catalog leaves present when the grant is saved, so future catalog additions reach only `{ full: true }` rows. A pick matching no leaf throws `OperationPickError` (`code: 'unknown_operation_pick'`).
- **Event leaves (`events.*`):** event subscriptions such as `events.pull_request.opened` are picked like any other leaf (`commits.*` leaves them unselected while `{ full: true }` includes them); holders stream them over the sockets in [Relayed operations, sockets, and streams](#relayed-operations-sockets-and-streams) and never call them via `execute`.
- **Strict subset check (`narrowsOperations`):** a `{ full: true }` child scope never narrows a non-`full` parent, even if the parent lists every leaf currently in the catalog.
- **Derived UI tree (`operationTree`):** builds nested `OperationNode` trees from the flat dotted keys. Every node carries `pick`, and group nodes also carry `groupPick` (`commits.*`).

Each grant row names what it covers with `resourceModel`: one `IntegrationResource`, every resource of a kind on an `Integration`, or a `Project` the Signet may be used in. See [docs/GRANTS.md](./docs/GRANTS.md) for all grant and request schemas.

## Incoming `where` and outgoing grant lenses

Permitting `commits.read` still lets a holder query any branch and read every column unless input admission and output shaping travel with the grant and stay strictly narrower at every delegation hop.

### Incoming admission: `grantWhereSchema`

A grant row's `where` is a positive `@inixiative/json-rules` condition evaluated by the authorizing server against the incoming call's input fields before execution:

```ts
import { Operator } from '@inixiative/json-rules';
import { grantWhereSchema } from '@inixiative/signet';

const releaseOnly = grantWhereSchema.parse({
  field: 'branch',
  operator: Operator.equals,
  value: 'release',
});
// { field: 'branch', operator: 'equals', value: 'release' }

grantWhereSchema.safeParse({
  field: 'branch',
  operator: Operator.notEquals,
  value: 'main',
}).success; // false: it would hold on a call that names no branch

grantWhereSchema.safeParse({
  all: [
    { field: 'branch', operator: Operator.exists },
    { field: 'branch', operator: Operator.notEquals, value: 'main' },
  ],
}).success; // true: the exists fails first on a missing branch

grantWhereSchema.safeParse({ all: [] }).success; // false: vacuous groups are refused
```

- **Positive predicates only:** `grantWhereSchema` calls `@inixiative/json-rules` `validateRule(where, { positive: 'guardedExclusions' })`, so missing input fields fail closed. A literal `notEquals` or `notIn` needs a plain `exists` on the same field beside it in the outer `all`; every other negated operator, `notExists` and `isEmpty` included, is refused.
- **No vacuous groups or oversized requests:** empty `all`/`any` arrays and bare `true`/`false` literals are refused at any depth, and requested `where` JSON is capped at `grantWhereLimit` (16,000 characters). Stored rows read back through `storedWhereSchema` without dropping a holder's grant if a chained `where` grows past the request cap.

### Outgoing data shaping: `composeGrantLensChain` and `projectOperationRows`

`createOperationsLens` builds a resource kind's base **operations lens** from its catalog: each dotted segment of an operation becomes a relation, and each row-reading operation becomes a list of its row model.

In our running scenario, Alice's team policy filters `commits.read` to `branch === 'release'`, and Triage Bot's downstream grant omits `diff` and `author` from every `Commit` row:

```ts
import { Operator } from '@inixiative/json-rules';
import {
  composeGrantLensChain, createOperationsLens, describeWhetherLensFiltersOperationRows,
  GrantLensError, type LensBody, narrowOperationBranch, projectOperationRows,
} from '@inixiative/signet';

const baseLens = createOperationsLens({
  model: 'RepositoryOperations',
  operations: ['commits.read', 'commits.create', 'pulls.read'],
  rowModel: (op) =>
    op === 'commits.read' ? 'Commit' : op === 'pulls.read' ? 'PullRequest' : undefined,
  rowModels: {
    Commit: {
      id: { kind: 'scalar', type: 'String', isRequired: true },
      sha: { kind: 'scalar', type: 'String', isRequired: true },
      branch: { kind: 'scalar', type: 'String', isRequired: true },
      author: { kind: 'scalar', type: 'String', isRequired: true },
      message: { kind: 'scalar', type: 'String', isRequired: true },
      diff: { kind: 'scalar', type: 'String', isRequired: false },
    },
    PullRequest: {
      id: { kind: 'scalar', type: 'String', isRequired: true },
      number: { kind: 'scalar', type: 'Int', isRequired: true },
      title: { kind: 'scalar', type: 'String', isRequired: true },
    },
  },
});

const teamLens: LensBody = {
  root: narrowOperationBranch('commits.read', {
    where: { field: 'branch', operator: Operator.equals, value: 'release' },
  }),
};

const botLens: LensBody = {
  mapDefaults: {
    operations: { models: { Commit: { omits: ['diff', 'author'] } } },
  },
};

const grant = composeGrantLensChain(baseLens, [teamLens, botLens]);

const visible = projectOperationRows(grant.lens, 'commits.read', [
  { id: 'c1', sha: 'a1b2c3', branch: 'release', author: 'alice', message: 'Cut 1.2', diff: '@@ -1 +1 @@' },
  { id: 'c2', sha: 'd4e5f6', branch: 'main', author: 'bob', message: 'WIP', diff: '@@ -2 +2 @@' },
]);
// [{ id: 'c1', sha: 'a1b2c3', branch: 'release', message: 'Cut 1.2' }]

describeWhetherLensFiltersOperationRows(grant.lens, 'commits.read'); // true
describeWhetherLensFiltersOperationRows(grant.lens, 'pulls.read'); // false

// A downstream delegate cannot re-expose an omitted field:
const widenAttempt: LensBody = {
  mapDefaults: { operations: { models: { Commit: { picks: ['id', 'diff'] } } } },
};
try {
  composeGrantLensChain(baseLens, [teamLens, botLens, widenAttempt]);
} catch (error) {
  error instanceof GrantLensError; // true: 'diff' was omitted by ancestor
}
```

- **`createOperationsLens({ model, operations, rowModel, rowModels })`:** anchors the base lens at `model`, maps each operation to its row model name via `rowModel(op)` (`undefined` for operations like `commits.create` that read no rows), and declares each row model's fields as `@inixiative/field-map` `ModelEntry` definitions in `rowModels`.
- **`LensBody` (`root` vs. `mapDefaults`) and `GrantLens`:** each grant row stores one `LensBody`, where `root` narrows individual operation branches and `mapDefaults.operations.models.<Model>` sets defaults for a row model everywhere it appears (`operations` is the field-map name `createOperationsLens` registers). `omits` drops the listed fields and `picks` keeps only the listed fields; a downstream layer cannot pick a field an upstream layer omitted. `composeGrantLensChain` folds upstream-first `LensBody` entries into a `GrantLens` (`{ lens, narrowed }`, with `narrowed: false` when no lenses were supplied), validating each layer via `@inixiative/json-rules` `assertValidNarrowing` up to `grantLensChainLimit` (20) and throwing `GrantLensError` (`code: 'invalid_lens'`) on any widening attempt.
- **`narrowOperationBranch` and row-filter placement:** `narrowOperationBranch('commits.read', { where })` places a row filter at that operation's leaf branch. Placing a `where` above an operation's branch (on the root or a parent segment) would evaluate over the whole list instead of per row and is refused with `GrantLensError`. Negated operators are allowed inside outgoing lenses because lenses trim responses and decide no permission.
- **Lenses never toggle operations:** every row-reading branch starts turned on before the first narrowing, and `composeGrantLensChain` refuses any lens that turns a branch off. Operations belong strictly to the operation scope.
- **`describeWhetherLensFiltersOperationRows(lens, operation)`:** reads the composed lens without projecting rows and returns `true` when the branch is off or has any `where` clause along its path (`commits.read`), `false` when every row passes through (`pulls.read`).

Additional branch helpers are documented in [docs/GRANTS.md](./docs/GRANTS.md#lens-what-comes-back) and [docs/VERBS.md](./docs/VERBS.md).

## Proof of possession (DPoP)

A static bearer token can be replayed from any machine against any endpoint until it expires. When Triage Bot calls `commits.read` on the server's `/api/v1/access/execute` endpoint (the path the client's `execute` call posts to; see [Calling with a Signet](./docs/INSTALLATIONS.md#calling-with-a-signet)), it proves possession of its ES256 (P-256) device key with an RFC 9449 DPoP proof bound to the method, URL, single-use server nonce, and access token:

```ts
import { createSignetProof, generateSignetKey, keyThumbprint, signetPublicKey, verifySignetProof } from '@inixiative/signet';

const triageBotKey = generateSignetKey();
const triageBotPublicKey = signetPublicKey(triageBotKey);
const triageBotThumbprint = await keyThumbprint(triageBotPublicKey);

// Server issues a 43-character base64url single-use nonce (32 random bytes) and an opaque access token;
// `createSignetProof` and `verifySignetProof` bind any token string via its SHA-256 `ath` hash.
const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const triageBotToken = 'opaque_access_token_from_server';

const proof = await createSignetProof({
  privateKey: triageBotKey,
  publicKey: triageBotPublicKey,
  nonce,
  method: 'POST',
  url: 'https://api.example.com/api/v1/access/execute',
  token: triageBotToken,
});

const verified = await verifySignetProof({
  proof,
  method: 'POST',
  url: 'https://api.example.com/api/v1/access/execute',
  token: triageBotToken,
  keyThumbprint: triageBotThumbprint,
  now: new Date(),
});
// verified.keyThumbprint === triageBotThumbprint (RFC 7638 JWK thumbprint)
// verified.nonce === nonce
```

`verifySignetProof` checks eight bindings in one call: proof length (`<= 8192` bytes), ES256 signature and `typ: 'dpop+jwt'` header, P-256 JWK matching `keyThumbprint` (when supplied), `iat` within `[-60s, +5s]` of `now`, 16 to 128 character `jti`, 43-character base64url `nonce`, query/hash-stripped `htu` plus uppercase `htm`, and SHA-256 `ath` matching `token` (when supplied).

Device keys and credential files on disk are stored as owned `0600` files inside `0700` directories; see [On-disk layout](./docs/INSTALLATIONS.md#on-disk-layout).

## Relayed operations, sockets, and streams

When a resource lives on a host behind NAT or a firewall, the authorizing server admits Triage Bot's Signet and relays the call over the host's outbound WebSocket as a typed `operation.request` frame. Hosts define their catalog once with Zod and bind handlers with `makeRelayedOperations`:

```ts
import { makeRelayedOperations, type RelayedOperationCatalog, relayedOperationCommonRefusals, relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import { z } from 'zod';

const relayCatalog = {
  'commits.read': {
    input: z.strictObject({ branch: z.string().min(1), limit: z.number().int().min(1).max(50) }),
    context: z.strictObject({ repositoryId: z.uuid() }),
    result: z.strictObject({
      commits: z.array(
        z.strictObject({
          id: z.string(),
          sha: z.string(),
          branch: z.string(),
          author: z.string(),
          message: z.string(),
          diff: z.string().optional(),
        }),
      ),
    }),
    refusals: z.enum([...relayedOperationCommonRefusals, 'repo_not_found']),
    deniedRefusals: ['repo_not_found'] as const,
    timeoutMs: 15_000,
  },
} satisfies RelayedOperationCatalog;

const hostedRepositoryIds = new Set(['0195a000-0000-7000-8000-000000000001']);

const bound = makeRelayedOperations(relayCatalog, {
  'commits.read': async ({ repositoryId, input }) => {
    if (!hostedRepositoryIds.has(repositoryId)) {
      return relayedOperationRefusal('repo_not_found', 'Repository does not exist on this host');
    }
    const allCommits = [
      { id: 'c1', sha: 'a1b2c3', branch: 'release', author: 'alice', message: 'Cut 1.2', diff: '@@ -1 +1 @@' },
      { id: 'c2', sha: 'd4e5f6', branch: 'main', author: 'bob', message: 'WIP', diff: '@@ -2 +2 @@' },
    ];
    return relayedOperationResult({ commits: allCommits.slice(0, input.limit) });
  },
});
```

- **`input`, `context`, and `result`:** Zod schemas for the call payload, flat server-supplied context fields (spread onto each `operation.request` frame and handler argument, so `repositoryId` arrives beside `input`), and the success result. The server passes `result.commits` through `projectOperationRows` before returning it to Triage Bot.
- **`relayedOperationResult` and `relayedOperationRefusal`:** build the `{ ok: true, result }` and `{ ok: false, refusal, message? }` outcomes a handler returns (refusal messages are truncated to 500 characters).
- **`refusals`, `relayedOperationCommonRefusals`, `deniedRefusals`, and `timeoutMs`:** `relayedOperationCommonRefusals` supplies `['invalid_request', 'failed']`, which `InstallationSocket` emits automatically on schema errors or uncaught throws; `deniedRefusals` lists which refusal codes count as authorization denials; `timeoutMs` caps how long the server waits for `operation.response`.

Pass `operations: bound` into `InstallationSocket` to serve those handlers automatically. A Signet's revision increments each time its grants change, and each inbound `operation.request` (carrying `requestId`, `signetId`, and the revision the server admitted as `acceptedRevision`) is parsed against the `requestSchema` that `makeRelayedOperations` builds from the frame header, `context`, and `input`, passed to the handler, and answered with an `operation.response` validated against its matching `responseSchema`.

The remaining client, pairing, streaming, and viewer classes share the same wire contracts and proof layer:

| Area | Classes and role | Guide |
| --- | --- | --- |
| Calling with a Signet | `SignetClient` and `SignetHolders` present an enrolled Signet over HTTP, coalesce concurrent token renewals, and cache grant descriptions. | [Calling with a Signet](./docs/INSTALLATIONS.md#calling-with-a-signet) |
| Pairing a device | `pairInstallation`, `holdInstallationSignets`, and `holdPersonSignets` register an installation key, await owner review, and keep `0600` credential files synced under one lock. | [Installations and holders](./docs/INSTALLATIONS.md) |
| Host socket and viewer relay | `InstallationSocket` and `ViewerRelay` maintain the outbound WebSocket for snapshots (with HTTP polling fallback), relayed operations, protocol extensions, and chunked HTTP/WebSocket viewer traffic. | [Relayed operations](./docs/OPERATIONS.md), [The installation socket](./docs/INSTALLATIONS.md#the-installation-socket) |
| Live events and data streams | `SignetSocket`, `EventStreams`, and `DataStreams` keep live event channels and custom data streams open, with pacing, backpressure, gap reporting, and automatic reopen on revision or reconnect. | [Integration events](./docs/EVENTS.md) |

## How it composes

For one Triage Bot call to `commits.read`, four packages split the work in order:

1. `@inixiative/signet` (`verifySignetProof`) verifies Triage Bot's DPoP proof against its registered device key, single-use nonce, URL, method, and access token.
2. [`@inixiative/permissions`](https://github.com/inixiative/permissions) evaluates on the authorizing server whether Alice's grant still admits Triage Bot's request against that repository.
3. The authorizing server evaluates the grant row's `where` condition (shape-checked at request time by `grantWhereSchema`) against the call input, then relays an `operation.request` frame that the host's `InstallationSocket` answers with `result.commits`.
4. `@inixiative/signet` composes the delegation chain of `LensBody` entries over the `createOperationsLens` tree (built from [`@inixiative/field-map`](https://github.com/inixiative/field-map) `ModelEntry` definitions) and calls `projectOperationRows`, which runs [`@inixiative/json-rules`](https://github.com/inixiative/json-rules) `projectRows` to drop non-`release` commits and omit `diff` and `author` before returning the response.

## Footprint

**`v0.38.1`:** 5,201 lines (194 KB) of production TypeScript across 19 files in `src/`; 6,705 lines (241 KB) across 24 files in `test/` (21 test files, 212 tests, 894 assertions); 201 runtime exports plus 103 type exports (304 total; `@inixiative/signet/contracts` exports 144 runtime of 215 total; `@inixiative/signet/proof` exports 5).

## Documentation

- [Grants and lenses (`docs/GRANTS.md`)](./docs/GRANTS.md): grant row schemas, request schemas, operation picks, lens chains, and `where` validation rules.
- [Installations and holders (`docs/INSTALLATIONS.md`)](./docs/INSTALLATIONS.md): device pairing, credential file layout, `InstallationSocket`, `ViewerRelay`, `SignetClient`, and `SignetHolders`.
- [Relayed operations (`docs/OPERATIONS.md`)](./docs/OPERATIONS.md): relayed operation request/response framing, refusals, and handler binding.
- [Integration events (`docs/EVENTS.md`)](./docs/EVENTS.md): live event channels, stream pacing, gap semantics, deduplication, and event lens fields.
- [Verb catalog (`docs/VERBS.md`)](./docs/VERBS.md): every lens, relayed-operation, viewer, and bootstrap verb and internal invariant, enforced by `test/verbs.test.ts`.

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

MIT
