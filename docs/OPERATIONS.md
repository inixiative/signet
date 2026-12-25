# Operations

An operation is a dotted leaf in a resource kind's catalog. Provider-specific operation catalogs and input schemas live outside `@inixiative/signet`; this package owns the generic operation-pick syntax, operations-lens primitives, and relayed-operation wire framing.

## Relayed operations

For a resource hosted on an installation, the authorizing server admits the call, then relays it over the host's `InstallationSocket` as one `operation.request` frame and reads its `operation.response`.

```mermaid
sequenceDiagram
  participant H as Holder
  participant S as Authorizing server
  participant I as Host installation
  H->>S: execute (Signet + DPoP)
  S->>S: admit: grant, where, meter
  S->>I: operation.request
  I-->>S: operation.response (result or refusal)
  S-->>H: result
```

The answer carries the request's id, so it isn't tied to the connection that asked. When that connection is lost while the host works (the server restarts, for example), `InstallationSocket` sends the answer on the next one. A server with several instances must accept an answer on any of them.

Generic primitives in `src/relayedOperations.ts`:

| Name | Holds |
| --- | --- |
| `RelayedOperationDefinition`, `RelayedOperationCatalog` | Wire contract shape for one relayed operation (input, flat context, result, refusals, denied refusals, timeout). |
| `makeRelayedOperations(catalog, handlers)` | Binds a provider catalog and host handlers for `InstallationSocket`. |
| `operationRequestFrameSchema`, `operationResponseFrameSchema`, `operationOutcomeSchema` | Frame and outcome schema builders parameterized by operation definition. |
| `operationResponseEnvelopeSchema` | Envelope schema before the server matches a response to its pending request. |
| `relayedOperationCommonRefusals` | The two refusals every relayed operation has: `invalid_request`, `failed`. |
| `relayedOperationResult`, `relayedOperationRefusal` | Outcome constructors. |
