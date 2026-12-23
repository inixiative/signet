import { describe, expect, it, test } from 'bun:test';
import {
  type Condition,
  check,
  lensVisit,
  type ModelNarrowing,
  projectLens,
} from '@inixiative/json-rules';
import {
  composeGrantLensChain,
  conditionOverOperationRows,
  createOperationsLens,
  type DroppedEntry,
  describeWhetherLensFiltersOperationRows,
  entitlementChangeRequestSchema,
  GrantLensError,
  grantLensChainLimit,
  grantResourceSchema,
  grantWhereLimit,
  grantWhereSchema,
  type LensBody,
  lensNarrowingSchema,
  narrowEveryOperationBranch,
  narrowOperationBranch,
  narrowRowModelOnEveryBranch,
  nestRowsAtOperation,
  operationsMapName,
  ownerIdFields,
  parseInstallationSignets,
  projectOperationRows,
  readRowsAtOperation,
  registeredResourceSchema,
  requestedResourceSchema,
  signetGrantSchema,
  signetOwnerModelSchema,
  signetProposalSchema,
  signetResourceSchema,
} from '../src';
import { createTestOperationsLens } from './createTestOperationsLens';

const uuid = () => Bun.randomUUIDv7();
const integrationResourceId = uuid();
const projectId = uuid();

const commitPin = { where: { field: 'sha', operator: 'equals' as const, value: 'a'.repeat(40) } };
/** A narrowing of a GitHub repository's operations lens: a pinned commit. */
const pinned: LensBody = {
  root: { relations: { commits: { relations: { read: {} } } } },
  mapDefaults: { operations: { models: { RepositoryCall: commitPin } } },
};
/** A re-delegated row's narrowing under it: it hides a field, it filters nothing. */
const trimmed: LensBody = {
  mapDefaults: { operations: { models: { RepositoryCall: { omits: ['message'] } } } },
};

describe('the grant resource contract', () => {
  test('an IntegrationResource row: full, or resolved leaves', () => {
    const row = {
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      full: false,
      operations: ['commits.read'],
      lens: pinned,
    };
    expect(grantResourceSchema.parse(row)).toEqual(row as never);
    expect(
      grantResourceSchema.parse({
        resourceModel: 'IntegrationResource',
        integrationResourceId,
        full: true,
      }),
    ).toEqual({ resourceModel: 'IntegrationResource', integrationResourceId, full: true });
  });

  test('a full row carries no operations, and a row that is not full carries some', () => {
    const base = { resourceModel: 'IntegrationResource', integrationResourceId } as const;
    expect(
      grantResourceSchema.safeParse({ ...base, full: true, operations: ['commits.read'] }).success,
    ).toBe(false);
    expect(grantResourceSchema.safeParse({ ...base, full: true, operations: [] }).success).toBe(
      false,
    );
    expect(grantResourceSchema.safeParse({ ...base, full: false }).success).toBe(false);
    expect(grantResourceSchema.safeParse({ ...base, full: false, operations: [] }).success).toBe(
      false,
    );
  });

  test('a Project row is the project alone: no full, operations or lens', () => {
    const project = { resourceModel: 'Project', projectId } as const;
    expect(grantResourceSchema.parse(project)).toEqual(project);
    for (const extra of [
      { full: true },
      { full: false },
      { operations: ['commits.read'] },
      { lens: [pinned] },
      { integrationResourceId },
    ])
      expect(grantResourceSchema.safeParse({ ...project, ...extra }).success).toBe(false);
  });

  test('exactly one id, the one its arm names', () => {
    expect(
      grantResourceSchema.safeParse({ resourceModel: 'IntegrationResource', projectId, full: true })
        .success,
    ).toBe(false);
    expect(
      grantResourceSchema.safeParse({
        resourceModel: 'IntegrationResource',
        integrationResourceId,
        projectId,
        full: true,
      }).success,
    ).toBe(false);
    expect(grantResourceSchema.safeParse({ resourceModel: 'Project' }).success).toBe(false);
    expect(
      grantResourceSchema.safeParse({ resourceModel: 'Tag', integrationResourceId, full: true })
        .success,
    ).toBe(false);
  });

  test("a row's lens is one narrowing: no layers, ids, parents, base or any other key", () => {
    expect(lensNarrowingSchema.parse(pinned)).toEqual(pinned);
    const row = {
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      full: false,
      operations: ['commits.read'],
    } as const;
    for (const lens of [
      { layers: [pinned] },
      [pinned],
      { ...pinned, id: 'request' },
      { ...pinned, parents: ['github:repository'] },
      { ...pinned, parent: {} },
      { ...pinned, model: 'Repository' },
      { ...pinned, terms: {} },
    ]) {
      expect(lensNarrowingSchema.safeParse(lens).success).toBe(false);
      expect(grantResourceSchema.safeParse({ ...row, lens }).success).toBe(false);
    }
  });

  test('round-trips through JSON, as a revision row is stored and read back', () => {
    const row = grantResourceSchema.parse({
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      full: false,
      operations: ['thread.read', 'thread.prompt'],
      lens: pinned,
    });
    expect(grantResourceSchema.parse(JSON.parse(JSON.stringify(row)))).toEqual(row);
  });
});

describe('what a party asks for', () => {
  test('by id: picks or full, with an optional narrowing and where', () => {
    const asked = signetResourceSchema.parse({
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      operations: { picks: ['commits.*'] },
      where: { field: 'objectId', operator: 'equals', value: 'a'.repeat(40) },
      lens: {
        root: pinned.root,
        mapDefaults: { operations: { models: { RepositoryCall: commitPin } } },
      },
    });
    expect(asked).toMatchObject({
      operations: { picks: ['commits.*'] },
      where: { field: 'objectId' },
    });
    expect(
      signetResourceSchema.parse({
        resourceModel: 'IntegrationResource',
        integrationResourceId,
        operations: { full: true },
      }),
    ).toEqual({
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      operations: { full: true },
    });
    // An ask's lens is one narrowing too, never a list of layers.
    expect(
      signetResourceSchema.safeParse({
        resourceModel: 'IntegrationResource',
        integrationResourceId,
        operations: { full: true },
        lens: { layers: [pinned] },
      }).success,
    ).toBe(false);
    // Resolved leaves are what Kingdom stores, not what a party asks with.
    expect(
      signetResourceSchema.safeParse({
        resourceModel: 'IntegrationResource',
        integrationResourceId,
        operations: ['commits.read'],
      }).success,
    ).toBe(false);
  });

  test('a project is asked for by id alone', () => {
    expect(signetResourceSchema.parse({ resourceModel: 'Project', projectId })).toEqual({
      resourceModel: 'Project',
      projectId,
    });
    expect(
      signetResourceSchema.safeParse({
        resourceModel: 'Project',
        projectId,
        operations: { full: true },
      }).success,
    ).toBe(false);
  });

  test('by kind on a named integration, when the asker does not know the id', () => {
    const byKind = {
      resourceKind: 'widget',
      externalId: 'widget_a',
      operations: { picks: ['items.read', 'items.write'] },
    };
    const integrationId = Bun.randomUUIDv7();
    const asked = requestedResourceSchema.parse({ ...byKind, integrationId });
    expect(asked).toMatchObject({
      resourceKind: 'widget',
      externalId: 'widget_a',
      integrationId,
      operations: { picks: ['items.read', 'items.write'] },
    });
    expect(requestedResourceSchema.safeParse(byKind).success).toBe(false);
    const { externalId: _id, ...everyWidget } = byKind;
    expect(requestedResourceSchema.safeParse({ ...everyWidget, integrationId }).success).toBe(true);
    expect(
      requestedResourceSchema.safeParse({ ...byKind, integrationId, externalId: '' }).success,
    ).toBe(false);
  });

  test('an installation registering asks by kind alone: its integration does not exist yet', () => {
    const byKind = {
      resourceKind: 'archiveLibrary',
      operations: { picks: ['sessions.write'] },
    };
    expect(registeredResourceSchema.parse(byKind)).toMatchObject(byKind);
    expect(
      registeredResourceSchema.safeParse({ ...byKind, integrationId: Bun.randomUUIDv7() }).success,
    ).toBe(false);
  });
});

describe('the grant as a holder reads it', () => {
  test("carries the integration's provider on resource and scope rows, and only there", () => {
    const integrationId = Bun.randomUUIDv7();
    const id = Bun.randomUUIDv7();
    const resourceRow = {
      id,
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      integrationId,
      kind: 'repository',
      full: true,
    };
    const scopeRow = {
      id,
      resourceModel: 'Integration',
      integrationId,
      kind: 'thread',
      full: true,
    };
    expect(signetGrantSchema.parse({ ...resourceRow, provider: 'github' })).toMatchObject({
      provider: 'github',
    });
    expect(signetGrantSchema.parse({ ...scopeRow, provider: 'foundry' })).toMatchObject({
      provider: 'foundry',
    });
    expect(signetGrantSchema.parse(resourceRow)).not.toHaveProperty('provider');
    expect(signetGrantSchema.safeParse({ ...scopeRow, provider: '' }).success).toBe(false);
    expect(
      signetGrantSchema.parse({ id, resourceModel: 'Project', projectId, provider: 'github' }),
    ).not.toHaveProperty('provider');
  });

  test('carries the resource kind and the integration the resource is on', () => {
    const integrationId = Bun.randomUUIDv7();
    const row = {
      resourceModel: 'IntegrationResource',
      integrationResourceId,
      kind: 'repository',
      externalId: 'inixiative/signet',
      full: true,
    };
    const id = Bun.randomUUIDv7();
    const grant = signetGrantSchema.parse({ ...row, id, integrationId });
    expect(grant).toMatchObject({
      kind: 'repository',
      externalId: 'inixiative/signet',
      integrationId,
      full: true,
    });
    expect(signetGrantSchema.safeParse({ ...row, id }).success).toBe(false);
    expect(signetGrantSchema.safeParse({ ...row, integrationId }).success).toBe(false);
    expect(signetGrantSchema.parse({ id, resourceModel: 'Project', projectId })).toEqual({
      id,
      resourceModel: 'Project',
      projectId,
    });
    expect(
      signetGrantSchema.safeParse({
        resourceModel: 'IntegrationResource',
        integrationResourceId,
        kind: 'repository',
        externalId: 'inixiative/signet',
        integrationId: Bun.randomUUIDv7(),
        full: true,
        operations: ['commits.read'],
      }).success,
    ).toBe(false);
  });
});

describe('a row over a scope', () => {
  const integrationId = Bun.randomUUIDv7();
  const scope = {
    resourceModel: 'Integration',
    integrationId,
    kind: 'conversation',
    full: false,
    operations: ['thread.read', 'prompt.resolve', 'member.log'],
  } as const;

  test('names every resource of a kind on an integration, or only a project of them', () => {
    expect(grantResourceSchema.parse(scope)).toEqual(scope as never);
    const inProject = { ...scope, projectId };
    expect(grantResourceSchema.parse(inProject)).toEqual(inProject as never);
    expect(signetGrantSchema.parse({ ...inProject, id: Bun.randomUUIDv7() })).toMatchObject({
      kind: 'conversation',
      projectId,
    });
    expect(grantResourceSchema.safeParse({ ...scope, kind: undefined }).success).toBe(false);
    expect(grantResourceSchema.safeParse({ ...scope, integrationResourceId }).success).toBe(false);
    expect(grantResourceSchema.safeParse({ ...scope, full: true }).success).toBe(false);
  });

  test('is asked for with picks, a lens and a where, like one resource', () => {
    const ask = {
      resourceModel: 'Integration',
      integrationId,
      resourceKind: 'conversation',
      operations: { picks: ['thread.*', 'member.log'] },
    };
    expect(signetResourceSchema.parse(ask)).toEqual(ask as never);
    expect(signetResourceSchema.parse({ ...ask, projectId })).toMatchObject({ projectId });
    expect(signetResourceSchema.safeParse({ ...ask, resourceKind: undefined }).success).toBe(false);
    expect(signetResourceSchema.safeParse({ ...ask, externalId: 'thread_a' }).success).toBe(false);
  });
});

/** A real operations lens per sample kind, and a grant's `GrantLens` composed over it as Kingdom would. */
const document = { kind: 'scalar', type: 'String' } as const;
const sampleDocOps = ['documents.read', 'documents.search', 'sessions.write', 'sessions.delete'];
const docBase = createTestOperationsLens(sampleDocOps, 'SampleDoc', {
  id: document,
  projectId: document,
  title: document,
  content: document,
});
const sampleRepoOps = ['commits.read', 'trees.read', 'blobs.read'];
const repositoryBase = createTestOperationsLens(sampleRepoOps, 'RepositoryCall', {
  sha: document,
  message: document,
});

describe("operations lenses, read at each operation's branch", () => {
  const docs = (...chain: LensBody[]) => composeGrantLensChain(docBase, chain);
  const documents = (narrowing: ModelNarrowing) =>
    narrowRowModelOnEveryBranch(sampleDocOps, 'SampleDoc', narrowing);
  const onlyChosen = documents({ where: { field: 'id', operator: 'in', value: ['x'] } });
  const repository = (...chain: LensBody[]) => composeGrantLensChain(repositoryBase, chain);

  test('describeWhetherLensFiltersOperationRows reports whether a branch holds back rows', () => {
    expect(describeWhetherLensFiltersOperationRows(docs(onlyChosen).lens, 'documents.search')).toBe(
      true,
    );
    expect(
      describeWhetherLensFiltersOperationRows(docs(documents({})).lens, 'documents.search'),
    ).toBe(false);
  });

  test('a narrowing of one branch leaves the others as they are; no lens leaves an operation off', () => {
    const readOnly = { root: narrowOperationBranch('documents.read', {}) } as LensBody;
    expect(lensVisit(docs(readOnly).lens, 'documents.search')?.model).toBe('SampleDoc');
    expect(lensVisit(docs(readOnly).lens, 'documents.read')?.model).toBe('SampleDoc');
    for (const hides of [
      { root: { relations: { documents: { omits: ['search'] } } } },
      { root: { omits: ['documents'] } },
    ])
      expect(() => docs(hides as LensBody)).toThrow(
        'A lens filters what an operation returns; it cannot leave an operation off',
      );
  });

  const projects = createTestOperationsLens(['documents.read', 'documents.search'], 'SampleDoc', {
    id: document,
    projectId: document,
  });
  const inP1 = { field: 'projectId', operator: 'equals', value: 'p1' } as Condition;
  const rows = [
    { id: 'a', projectId: 'p1' },
    { id: 'b', projectId: 'p2' },
  ];
  const read = (body: LensBody, operation: string) => {
    return projectOperationRows({ parent: projects, ...body }, operation, rows);
  };

  test("a where at an operation's own branch filters its rows and leaves other branches alone", () => {
    const atLeaf = {
      root: narrowEveryOperationBranch(['documents.read', 'documents.search'], (operation) =>
        operation === 'documents.read' ? { where: inP1 } : {},
      ),
    } as LensBody;
    expect(read(atLeaf, 'documents.read')).toEqual([{ id: 'a', projectId: 'p1' }]);
    expect(read(atLeaf, 'documents.search')).toEqual(rows);
    expect(composeGrantLensChain(projects, [atLeaf]).narrowed).toBe(true);
  });

  test('a where above a branch would show every row once one matched, so it is refused', () => {
    const aboveBranch = {
      root: {
        ...narrowEveryOperationBranch(['documents.read', 'documents.search']),
        where: conditionOverOperationRows('documents.read', inP1),
      },
    } as LensBody;
    // The leak the refusal is for: p2's document comes back beside p1's.
    expect(read(aboveBranch, 'documents.read')).toEqual(rows);
    const refusal = /never above it/;
    expect(() => composeGrantLensChain(projects, [aboveBranch])).toThrow(GrantLensError);
    expect(() => composeGrantLensChain(projects, [aboveBranch])).toThrow(refusal);
    const atDocuments = narrowEveryOperationBranch(['documents.read', 'documents.search']);
    (atDocuments.relations?.documents as ModelNarrowing).where = conditionOverOperationRows(
      'search',
      inP1,
    );
    expect(() => composeGrantLensChain(projects, [{ root: atDocuments } as LensBody])).toThrow(
      refusal,
    );
    const pinnedAbove = {
      root: {
        ...narrowEveryOperationBranch(sampleRepoOps),
        where: conditionOverOperationRows('commits.read', {
          field: 'sha',
          operator: 'equals',
          value: 'a'.repeat(40),
        }),
      },
    } as LensBody;
    expect(() => repository(pinnedAbove)).toThrow(refusal);
  });

  test('a chain composes each narrowing over the one above it; none hides an operation', () => {
    const readOnly = { root: narrowEveryOperationBranch(['documents.read']) };
    const search = (chain: unknown[]) =>
      projectOperationRows(composeGrantLensChain(projects, chain).lens, 'documents.search', rows);
    expect(composeGrantLensChain(projects, [readOnly, readOnly]).lens).toHaveProperty('parent');
    expect(search([])).toEqual(rows);
    expect(search([readOnly])).toEqual(rows);
    expect(composeGrantLensChain(projects).narrowed).toBe(false);
    expect(composeGrantLensChain(projects, [readOnly]).narrowed).toBe(true);
    for (const stored of [
      [{ ...readOnly, id: 'request' }],
      [{ layers: [readOnly] }],
      ['whole'],
      [{ root: { relations: { nowhere: {} } } }],
    ])
      expect(() => composeGrantLensChain(projects, stored)).toThrow(GrantLensError);
  });

  test('only an absent lens adds nothing; every lens that is present composes as json-rules composes it', () => {
    const readOnly = { root: narrowEveryOperationBranch(['documents.read']) };
    const every = composeGrantLensChain(projects);
    expect(every.narrowed).toBe(false);
    for (const chain of [[null], [undefined, null], Array(grantLensChainLimit).fill(undefined)])
      expect(composeGrantLensChain(projects, chain)).toEqual(every);
    const alone = composeGrantLensChain(projects, [readOnly]);
    for (const chain of [
      [undefined, readOnly],
      [readOnly, null],
      [null, readOnly, undefined],
    ])
      expect(composeGrantLensChain(projects, chain)).toEqual(alone);
    // `{}`, `{ root: {} }` and `{ root: { relations: {} } }` say the same thing: narrow nothing.
    for (const nothing of [{}, { root: {} }, { root: { relations: {} } }]) {
      const shown = composeGrantLensChain(projects, [nothing]);
      expect(shown.narrowed).toBe(true);
      expect(projectOperationRows(shown.lens, 'documents.read', rows)).toEqual(rows);
    }
    expect(
      composeGrantLensChain(projects, [
        {},
        { root: narrowEveryOperationBranch(['documents.read', 'documents.search']) },
      ]).narrowed,
    ).toBe(true);
  });

  test('a lens that names no operation leaves every operation as it is', () => {
    const unticked = composeGrantLensChain(repositoryBase, [
      { root: narrowEveryOperationBranch([]) },
    ]);
    expect(unticked.narrowed).toBe(true);
    for (const operation of sampleRepoOps) {
      expect(lensVisit(unticked.lens, operation)).not.toBeNull();
      expect(describeWhetherLensFiltersOperationRows(unticked.lens, operation)).toBe(false);
    }
  });

  test('two narrowings compose as two stacked layers did on 0.18', () => {
    const chained = composeGrantLensChain(repositoryBase, [pinned, trimmed]);
    const projection = projectLens(chained.lens);
    expect(projection).toEqual(
      projectLens({
        parent: { parent: composeGrantLensChain(repositoryBase).lens, ...pinned },
        ...trimmed,
      }),
    );
    const readVisit = lensVisit(chained.lens, 'commits.read');
    expect(Object.keys(readVisit?.fields ?? {})).toEqual(['sha']);
    expect(readVisit?.whereClauses).toEqual([commitPin.where]);
  });

  test('a lens naming one operation leaves every other on, so a later lens may narrow another', () => {
    const commitsOnly = { root: narrowOperationBranch('commits.read', {}) };
    const trees = { root: narrowOperationBranch('trees.read', {}) };
    expect(composeGrantLensChain(repositoryBase, [trees]).narrowed).toBe(true);
    expect(
      lensVisit(composeGrantLensChain(repositoryBase, [commitsOnly, trees]).lens, 'trees.read'),
    ).not.toBeNull();
  });

  test(`a chain composes at most ${grantLensChainLimit} narrowings`, () => {
    const readOnly = { root: narrowEveryOperationBranch(['documents.read']) };
    const chain = (length: number) => Array.from({ length }, () => readOnly);
    expect(composeGrantLensChain(projects, chain(grantLensChainLimit)).narrowed).toBe(true);
    expect(() => composeGrantLensChain(projects, chain(grantLensChainLimit + 1))).toThrow(
      GrantLensError,
    );
    expect(() =>
      composeGrantLensChain(projects, Array(grantLensChainLimit + 1).fill(null)),
    ).toThrow(GrantLensError);
  });

  test('every branch is turned on once, each leaf with its own narrowing', () => {
    expect(
      narrowEveryOperationBranch(['documents.read', 'documents.search', 'sessions.write']),
    ).toEqual({
      relations: {
        documents: { relations: { read: {}, search: {} } },
        sessions: { relations: { write: {} } },
      },
    });
    expect(narrowEveryOperationBranch(['items.read'], () => ({ picks: ['id'] }))).toEqual({
      relations: { items: { relations: { read: { picks: ['id'] } } } },
    });
  });

  test('an operations lens has a branch per operation; one that reads no rows has no leaf to turn on', () => {
    const operations = ['documents.read', 'sessions.delete'];
    const rowModel = (operation: string) =>
      operation === 'documents.read' ? 'SampleDoc' : undefined;
    const base = createOperationsLens({
      model: 'SampleOperation',
      operations,
      rowModel,
      rowModels: { SampleDoc: { id: document } },
    });
    expect(base.model).toBe('SampleOperation');
    expect(base.maps[operationsMapName]?.models).toEqual({
      SampleOperation: {
        fields: {
          documents: expect.objectContaining({ type: 'SampleOperation_documents' }),
          sessions: expect.objectContaining({ type: 'SampleOperation_sessions' }),
        },
      },
      SampleOperation_documents: {
        fields: { read: expect.objectContaining({ type: 'SampleDoc', isList: true }) },
      },
      SampleOperation_sessions: {
        fields: { delete: { kind: 'scalar', type: 'Boolean', isRequired: false } },
      },
      SampleDoc: { fields: { id: document } },
    });
    const generate = (catalog: string[], row = 'SampleDoc') =>
      createOperationsLens({
        model: 'Ops',
        operations: catalog,
        rowModel: () => row,
        rowModels: {},
      });
    // A catalog the tree can't hold apart is refused, never merged into operations nobody declared.
    expect(() => generate(['x_y.read', 'x.y.write'])).toThrow();
    expect(() => generate(['documents', 'documents.read'])).toThrow();
    expect(() => generate(['documents.read'], 'Ops_documents')).toThrow();
    const root = narrowEveryOperationBranch(operations, (operation) =>
      rowModel(operation) ? {} : undefined,
    );
    expect(root).toEqual({ relations: { documents: { relations: { read: {} } }, sessions: {} } });
    expect(projectOperationRows({ parent: base, root }, 'documents.read', [{ id: 'a' }])).toEqual([
      { id: 'a' },
    ]);
    // A row with no narrowing reads exactly that root: every branch the base has.
    expect(composeGrantLensChain(base).lens).toEqual({ parent: base, root });
    expect(narrowRowModelOnEveryBranch(['documents.read'], 'SampleDoc', { picks: ['id'] })).toEqual(
      {
        root: { relations: { documents: { relations: { read: {} } } } },
        mapDefaults: { operations: { models: { SampleDoc: { picks: ['id'] } } } },
      },
    );
  });
});

test("rows sit at their operation's branch of the record a lens reads", () => {
  const rows = [{ id: 'item_1' }];
  expect(nestRowsAtOperation('items.read', rows)).toEqual({ items: { read: rows } });
  expect(readRowsAtOperation(nestRowsAtOperation('items.read', rows), 'items.read')).toEqual(rows);
  expect(readRowsAtOperation({ items: {} }, 'items.read')).toEqual([]);
  expect(
    conditionOverOperationRows('documents.read', { field: 'id', operator: 'equals', value: 'x' }),
  ).toEqual({
    field: 'documents.read',
    arrayOperator: 'any',
    condition: { field: 'id', operator: 'equals', value: 'x' },
  });
});

describe('a resource ask carries an incoming where, and a request names its owner', () => {
  it('a where rides beside the lens on a resource ask', () => {
    const ask = signetResourceSchema.parse({
      resourceModel: 'IntegrationResource',
      integrationResourceId: Bun.randomUUIDv7(),
      operations: { picks: ['messages.read'] },
      where: { field: 'query', operator: 'startsWith', value: 'release' },
    });
    expect(ask.resourceModel === 'IntegrationResource' && ask.where).toEqual({
      field: 'query',
      operator: 'startsWith',
      value: 'release',
    });
  });

  it('a request may name the owner it asks', () => {
    const owner = {
      ownerModel: 'User' as const,
      userId: Bun.randomUUIDv7(),
      organizationId: null,
      spaceId: null,
      integrationId: null,
    };
    const proposal = signetProposalSchema.parse({
      name: 'Release notes',
      lifecycle: 'ongoing',
      expiresAt: null,
      maxRequests: null,
      owner,
      resources: [
        {
          resourceModel: 'IntegrationResource',
          integrationResourceId: Bun.randomUUIDv7(),
          operations: { full: true },
        },
      ],
    });
    expect(proposal.owner).toEqual(owner);
  });
});

describe('a where is a bounded, positive json-rules condition', () => {
  const asks = (where: unknown) =>
    signetResourceSchema.safeParse({
      resourceModel: 'IntegrationResource',
      integrationResourceId: Bun.randomUUIDv7(),
      operations: { picks: ['messages.read'] },
      where,
    }).success;

  it('refuses an empty object, junk, a negated rule and an oversized one', () => {
    expect(grantWhereSchema.safeParse({}).success).toBe(false);
    expect(grantWhereSchema.safeParse({ any: 'nope', field: 3 }).success).toBe(false);
    expect(
      grantWhereSchema.safeParse({ field: 'threadId', operator: 'notEquals', value: 'x' }).success,
    ).toBe(false);
    const huge = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`k${index}`, 'x'.repeat(100)]),
    );
    expect(grantWhereSchema.safeParse(huge).success).toBe(false);
    const longIn = { field: 'threadId', operator: 'in', value: ['x'.repeat(grantWhereLimit)] };
    expect(grantWhereSchema.safeParse(longIn).success).toBe(false);
    expect(asks({})).toBe(false);
  });

  it('refuses an empty all or any at any depth: one admits everything, the other nothing', () => {
    const rule = { field: 'threadId', operator: 'equals', value: 'main' };
    expect(asks({ all: [] })).toBe(false);
    expect(asks({ any: [] })).toBe(false);
    expect(asks({ all: [rule, { any: [] }] })).toBe(false);
    expect(asks({ any: [{ all: [rule, { all: [] }] }] })).toBe(false);
    expect(asks({ all: [true] })).toBe(false);
    expect(asks({ any: [true, rule] })).toBe(false);
    expect(asks({ all: [rule, { any: [false] }] })).toBe(false);
    expect(asks({ all: [rule, { any: [rule] }] })).toBe(true);
  });

  it('accepts a literal exclusion only beside an exists on the same field, so a missing one fails', () => {
    const exists = { field: 'branch', operator: 'exists' };
    const notMain = { field: 'branch', operator: 'notEquals', value: 'main' };
    const where = { all: [exists, notMain] };
    expect(asks(where)).toBe(true);
    expect(check(where as Condition, { branch: 'feature' })).toBe(true);
    for (const call of [{}, { branch: null }, { branch: 'main' }])
      expect(check(where as Condition, call)).not.toBe(true);
    expect(asks({ all: [notMain] })).toBe(false);
    expect(asks({ all: [{ field: 'path', operator: 'exists' }, notMain] })).toBe(false);
  });

  it('accepts a positive condition, nested ones included', () => {
    expect(asks({ field: 'threadId', operator: 'in', value: ['main'] })).toBe(true);
    expect(
      grantWhereSchema.safeParse({
        all: [
          { field: 'threadId', operator: 'equals', value: 'main' },
          { any: [{ field: 'query', operator: 'startsWith', value: 'release' }] },
        ],
      }).success,
    ).toBe(true);
  });
});

describe("a request's owner names exactly the ids its model needs", () => {
  const id = () => Bun.randomUUIDv7();
  const propose = (owner: unknown) =>
    signetProposalSchema.safeParse({
      name: 'n',
      lifecycle: 'ongoing',
      expiresAt: null,
      maxRequests: null,
      owner,
      resources: [
        {
          resourceModel: 'IntegrationResource',
          integrationResourceId: id(),
          operations: { full: true },
        },
      ],
    }).success;
  const owner = (
    ownerModel: string,
    ids: Partial<Record<'userId' | 'organizationId' | 'spaceId' | 'integrationId', string>>,
  ) => ({
    ownerModel,
    userId: null,
    organizationId: null,
    spaceId: null,
    integrationId: null,
    ...ids,
  });

  it('refuses an owner missing an id it needs, or carrying a key it does not know', () => {
    expect(propose(owner('User', {}))).toBe(false);
    expect(propose({ ...owner('User', { userId: id() }), extra: 1 })).toBe(false);
    expect(propose(owner('Organization', {}))).toBe(false);
    expect(propose(owner('Space', { spaceId: id() }))).toBe(false);
    expect(propose(owner('OrganizationUser', { organizationId: id() }))).toBe(false);
    expect(propose(owner('SpaceUser', { organizationId: id(), spaceId: id() }))).toBe(false);
    expect(propose(owner('User', { userId: id(), organizationId: id() }))).toBe(false);
    expect(propose(owner('Integration', {}))).toBe(false);
    expect(propose(owner('Integration', { integrationId: id(), userId: id() }))).toBe(false);
    expect(propose(owner('User', { userId: id(), integrationId: id() }))).toBe(false);
    expect(propose({ ownerModel: 'User', userId: id(), organizationId: null, spaceId: null })).toBe(
      false,
    );
  });

  it('accepts each owner model with its ids', () => {
    expect(propose(owner('User', { userId: id() }))).toBe(true);
    expect(propose(owner('Organization', { organizationId: id() }))).toBe(true);
    expect(propose(owner('Space', { organizationId: id(), spaceId: id() }))).toBe(true);
    expect(propose(owner('OrganizationUser', { organizationId: id(), userId: id() }))).toBe(true);
    expect(propose(owner('SpaceUser', { organizationId: id(), spaceId: id(), userId: id() }))).toBe(
      true,
    );
    expect(propose(owner('Integration', { integrationId: id() }))).toBe(true);
    expect(Object.keys(ownerIdFields).sort()).toEqual([...signetOwnerModelSchema.options].sort());
  });
});

describe('a grant view shows its incoming where', () => {
  it('a holder reads the where its grant admits calls by', () => {
    const where = { field: 'threadId', operator: 'equals', value: 'thread_a' };
    const view = signetGrantSchema.parse({
      id: Bun.randomUUIDv7(),
      resourceModel: 'IntegrationResource',
      integrationResourceId: Bun.randomUUIDv7(),
      integrationId: Bun.randomUUIDv7(),
      kind: 'conversation',
      externalId: 'thread_a',
      full: true,
      where,
    });
    expect(view.resourceModel === 'IntegrationResource' && view.where).toEqual(where);
  });

  it("a stored where past an ask's cap is read whole: the holder keeps its own row", () => {
    const where = {
      all: Array.from({ length: 400 }, (_, index) => ({
        field: `f${index}`,
        operator: 'equals',
        value: 'x'.repeat(30),
      })),
    };
    expect(JSON.stringify(where).length).toBeGreaterThan(grantWhereLimit);
    expect(grantWhereSchema.safeParse(where).success).toBe(false);
    const row = {
      id: Bun.randomUUIDv7(),
      resourceModel: 'IntegrationResource' as const,
      integrationResourceId: Bun.randomUUIDv7(),
      integrationId: Bun.randomUUIDv7(),
      kind: 'conversation',
      externalId: 'thread_a',
      full: true,
      where,
    };
    const dropped: DroppedEntry[] = [];
    const { signets } = parseInstallationSignets(
      {
        signets: [
          {
            signetId: Bun.randomUUIDv7(),
            name: 'held',
            enrollmentId: null,
            owner: {
              ownerModel: 'User',
              userId: Bun.randomUUIDv7(),
              organizationId: null,
              spaceId: null,
            },
            resources: [row],
          },
        ],
        hostedSignets: [],
      },
      dropped,
    );
    expect(dropped).toEqual([]);
    expect(signets[0]?.resources).toEqual([row]);
  });
});

describe("an Installation asks to change a Signet's entitlements with add and remove", () => {
  const signetId = Bun.randomUUIDv7();
  const rowId = Bun.randomUUIDv7();
  const byId = {
    resourceModel: 'IntegrationResource' as const,
    integrationResourceId: Bun.randomUUIDv7(),
    operations: { picks: ['thread.read'] },
  };
  const byKind = { resourceKind: 'subscription', operations: { picks: ['subscription.use'] } };

  it('a request adds resources by id or by kind, removes held rows by id, or both', () => {
    expect(entitlementChangeRequestSchema.parse({ signetId, add: [byId, byKind] })).toEqual({
      signetId,
      add: [byId, byKind],
      remove: [],
    });
    expect(entitlementChangeRequestSchema.parse({ signetId, remove: [rowId] })).toEqual({
      signetId,
      add: [],
      remove: [rowId],
    });
    expect(
      entitlementChangeRequestSchema.safeParse({ signetId, add: [byId], remove: [rowId] }).success,
    ).toBe(true);
  });

  it('a request that names nothing to add or remove is refused', () => {
    expect(entitlementChangeRequestSchema.safeParse({ signetId }).success).toBe(false);
    expect(
      entitlementChangeRequestSchema.safeParse({ signetId, add: [], remove: [] }).success,
    ).toBe(false);
  });
});
