# Verbs

Every operation signet performs has one verb, one public name per thing it applies to, and one
implementation. The verbs below `@inixiative/json-rules`'s own are `json-rules`'s (`json-rules/docs/VERBS.md`); signet
adds a verb only where `json-rules` has none for the job. `test/verbs.test.ts` enforces it: every
function `src/lens.ts` exports, and every exported function that takes or returns a lens, a
`GrantLens`, or a `LensBody`, must appear here, and every name here must be exported.

This file covers the lens surface, the relayed-operation contract, the viewer frames, and the client/infrastructure helpers.

## Lens: public API

| Verb | Name | json-rules verb it wraps | What it does |
| --- | --- | --- | --- |
| create | `createOperationsLens` | create (`createLens`) | Create a resource kind's operations lens from its catalog: one branch per dotted segment of each operation, each operation a list of the rows it reads. |
| narrow | `narrowEveryOperationBranch` | narrow (a relation is off "until the first narrowing over the base lens turns it on", `docs/LENS.md`) | Place a narrowing at every operation's branch, as a narrowing's `root`, each leaf holding its own row narrowing; narrowing a branch is what turns it on. |
| narrow | `narrowOperationBranch` | narrow (a `ModelNarrowing` placed at a relation path) | Place a narrowing of one operation's rows at that operation's branch of the root. |
| narrow | `narrowRowModelOnEveryBranch` | narrow (`mapDefaults`) | Narrow one row model wherever it is read, with every operation's branch turned on. |
| compose | `composeGrantLensChain` | compose (`composeLens`'s inner step, `assertValidNarrowing`) | Compose a grant row's lens chain, upstream first, over the operations lens, returning a `GrantLens`; refuse a `where` above an operation's branch. |
| project | `projectOperationRows` | project (`projectRows`) | Project one operation's rows through a lens: rows it filters out are gone, the rest trimmed. |
| nest | `nestRowsAtOperation` | none (new: the record `projectRows` reads) | Nest one operation's rows at its branch of the record an operations lens reads. |
| read | `readRowsAtOperation` | read (own properties only) | Read the rows at one operation's branch of a projected record. |
| re-root | `conditionOverOperationRows` | re-root (`prefixConditionFields` makes a dotted path the 4.0 gate refuses, so this wraps the condition in an `any` array rule) | Re-root a call's condition over an operation's rows onto the operations record, for `validateRuleInLens`. |
| describe | `describeWhetherLensFiltersOperationRows` | describe (one fact read off a structure without running it, as `clockUnit`), from project (`lensVisit` at each path from the anchor) | Describe whether a lens holds back any of an operation's rows: the branch off, or a `where` from the anchor down to it. |

Nouns: `LensBody` is a `json-rules` narrowing without its `parent` (`json-rules` names it only as
`Omit<LensNarrowing, 'parent'>`, "a layer's own part"); `lensNarrowingSchema` is its wire envelope;
`GrantLens` is `{ lens, narrowed }`; `grantLensChainLimit` is the most lenses a chain composes;
`operationsMapName` names the field map every operations lens is created under. `GrantLensError`
says a chain does not parse, is too long, does not compose, or filters above an operation's branch.

## Relayed operations: public API

The authorizing server relays an admitted call to an Installation as one `operation.request` and reads the host's
`operation.response` (`src/relayedOperations.ts`). Provider-specific relayed catalogs live outside this package
and bind to `InstallationSocket` through these generic primitives.

| Verb | Name | json-rules verb it wraps | What it does |
| --- | --- | --- | --- |
| make | `makeRelayedOperations` | none | Bind a provider's relayed operation catalog and host handlers for `InstallationSocket`. |
| noun (frame schema) | `operationRequestFrameSchema` | none | The schema of one relayed operation's `operation.request`: the common fields, the operation's context fields flat beside them, the operation, and its input. |
| noun (frame schema) | `operationResponseFrameSchema` | none | The schema of the `operation.response` answering one relayed operation, its outcome read by that operation's result and refusals. |
| noun (outcome schema) | `operationOutcomeSchema` | none | Outcome schema for one relayed operation (`{ ok: true, result }` or `{ ok: false, refusal, message? }`). |
| noun (outcome) | `relayedOperationResult` | none | A host's answer to a relayed operation: `{ ok: true, result }`. |
| noun (outcome) | `relayedOperationRefusal` | none | A host's refusal of a relayed operation: `{ ok: false, refusal, message? }`, the message cut to 500 characters. |

Nouns: `RelayedOperationDefinition`, `RelayedOperationCatalog`, `BoundRelayedOperation`,
`BoundRelayedOperations`, `relayedOperationCommonRefusals` (`invalid_request`, `failed`),
`OperationRequestFrame`, `OperationResponseFrame`, `operationResponseEnvelopeSchema`,
`RelayedOperationHandler`, `RelayedOperationHandlers`, `RelayedOperationResponder`,
`InstallationSocketExtension`, `InstallationSocketExtensionContext`,
`dataStreamWireCloseReasonSchema`.

## New verbs

Only one verb here is not `json-rules`'s: **nest** (`nestRowsAtOperation`). `json-rules` reads a
record (`projectRows`) but never builds one from rows at a path, so it has no word for it.
The others first named as new are `json-rules` verbs: a branch is turned on by narrowing it, and a
yes-or-no fact read off a lens is a description.

Read a visit, or whether a field is shown, with `json-rules` directly: `lensVisit(grant.lens,
operation)` and `walkLensPath(grant.lens, `${operation}.${field}`).outcome === 'resolved'`.

## Lens: internal verbs and their owners

| Verb | Owner | Rule (`test/verbs.test.ts`) |
| --- | --- | --- |
| split an operation into its branch segments | `src/lens.ts` (`branchOf`) | No `operation.split('.')` elsewhere. |
| build an array rule over an operation's rows | `src/lens.ts` (`conditionOverOperationRows`) | No `arrayOperator: 'any'` elsewhere. |
| project rows through a lens | `src/lens.ts` (`projectOperationRows`) | No `projectRows(` call elsewhere. |

## Viewer frames: public API

No verbs: the frames carry a browser's HTTP and WebSocket traffic for an Installation's own web
viewer, unread. Nouns: `ViewerHandlers` is what an Installation gives `InstallationSocket` to serve
its viewer (`request` answers a web `Request` with a `Response`; `socket` accepts the viewer's
WebSocket); `ViewerRelay` turns inbound `viewer.*` frames into those calls and outbound responses back;
`viewerHostFrameSchema` validates every inbound viewer frame; `viewerServerFrameSchema`
(`ViewerServerFrame`, including `viewerSocketMessageToServerFrameSchema` and
`viewerSocketCloseToServerFrameSchema`) validates every outbound viewer frame;
`viewerBodyChunkBytes`, `viewerMaxRequestBodyBytes`, and `viewerMaxSocketMessageChars` are the limits
both sides hold. `InstallationSocket.serveViewer(serving)` is the owner's switch.

## Client and infrastructure

| Verb | Name | What it does |
| --- | --- | --- |
| noun (origin) | `authorizingServerOrigin` | Validate and return an authorizing server's origin: HTTPS, or HTTP on `localhost`, `127.0.0.1`, or `[::1]`, with no path, query, hash, or credentials. |
| make | `makeCheckIn` | Return the function a hosted service calls each time its work moves; it reports a `CheckIn` (`checkInSchema`). |
| bootstrap | `bootstrapInfrastructureResource` | Enroll a server with its installation key and a single-use bootstrap token. |
