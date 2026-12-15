# Operations

An operation is a dotted leaf in a resource kind's catalog. Provider-specific operation catalogs and input schemas live in `@inixiative/integrations`; `@inixiative/signet` owns the generic operation-pick syntax, operations-lens primitives, and relayed-operation wire framing.

## Relayed operations

For a resource hosted on an installation, Kingdom admits the call, then relays it over the host's `InstallationSocket` as one `operation.request` frame and reads its `operation.response`.

```mermaid
sequenceDiagram
  participant H as Holder
  participant K as Kingdom
  participant I as Host installation
  H->>K: execute (Signet + DPoP)
  K->>K: admit: grant, where, meter
  K->>I: operation.request
  I-->>K: operation.response (result or refusal)
  K-->>H: result
```

Generic primitives in `src/relayedOperations.ts`:

| Name | Holds |
| --- | --- |
| `RelayedOperationDefinition`, `RelayedOperationCatalog` | Wire contract shape for one relayed operation (input, flat context, result, refusals, denied refusals, timeout). |
| `makeRelayedOperations(catalog, handlers)` | Binds a provider catalog and host handlers for `InstallationSocket`. |
| `operationRequestFrameSchema`, `operationResponseFrameSchema`, `operationOutcomeSchema` | Frame and outcome schema builders parameterized by operation definition. |
| `operationResponseEnvelopeSchema` | Envelope schema before Kingdom matches a response to its pending request. |
| `relayedOperationCommonRefusals` | The two refusals every relayed operation has: `invalid_request`, `failed`. |
| `relayedOperationResult`, `relayedOperationRefusal` | Outcome constructors. |
