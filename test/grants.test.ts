import { describe, expect, it, test } from 'bun:test';
import {
  type Condition,
  lensVisit,
  type ModelNarrowing,
  projectLens,
} from '@inixiative/json-rules';
import {
  archiveOperationSchema,
  composeGrantLensChain,
  conditionOverOperationRows,
  conversationActLevel,
  conversationPermissionSchema,
  conversationResourceKind,
  createOperationsLens,
  type DroppedEntry,
  declaredOperationSchema,
  describeWhetherLensFiltersOperationRows,
  entitlementChangeRequestSchema,
  GrantLensError,
  githubOperationSchema,
  grantLensChainLimit,
  grantResourceSchema,
  grantWhereLimit,
  grantWhereSchema,
  type LensBody,
  lensNarrowingSchema,
  narrowEveryOperationBranch,
  narrowOperationBranch,
  narrowRowModelOnEveryBranch,
  narrowsOperations,
  nestRowsAtOperation,
  operationsMapName,
  ownerIdFields,
  parseInstallationSignets,
  projectOperationRows,
  readRowsAtOperation,
  registeredResourceSchema,
  repositoryCallRows,
  requestedResourceSchema,
  resolveOperationPicks,
  signetGrantSchema,
  signetOwnerModelSchema,
  signetProposalSchema,
  signetResourceSchema,
  threadOperationSchema,
  threadRow,
  validateArchiveGrantLens,
  validateArchiveOperationLens,
  validateRepositoryGrantLens,
  validateRepositoryOperationLens,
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
      resourceKind: conversationResourceKind,
      externalId: 'thread_a',
      operations: { picks: ['thread.read', 'thread.prompt', 'member.wake'] },
    };
    const integrationId = Bun.randomUUIDv7();
    const asked = requestedResourceSchema.parse({ ...byKind, integrationId });
    expect(asked).toMatchObject({
      resourceKind: 'conversation',
      externalId: 'thread_a',
      integrationId,
      operations: { picks: ['thread.read', 'thread.prompt', 'member.wake'] },
    });
    expect(requestedResourceSchema.safeParse(byKind).success).toBe(false);
    // A conversation is asked for one at a time: no thread id would reach every conversation.
    const { externalId: _thread, ...everyConversation } = byKind;
    expect(requestedResourceSchema.safeParse({ ...everyConversation, integrationId }).success).toBe(
      false,
    );
    expect(
      requestedResourceSchema.safeParse({ ...byKind, integrationId, externalId: 'a:b' }).success,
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

describe('conversation permissions', () => {
  const held = (...permissions: string[]) =>
    conversationPermissionSchema.array().parse(permissions);

  test('are catalog entries nothing calls: none is a declared operation', () => {
    for (const permission of conversationPermissionSchema.options)
      expect(declaredOperationSchema.safeParse(permission).success).toBe(false);
    expect(conversationPermissionSchema.safeParse('thread.read').success).toBe(false);
    expect(conversationPermissionSchema.safeParse('agent.write').success).toBe(false);
  });

  test('are picked and narrowed like any operation', () => {
    const leaves = [...threadOperationSchema.options, ...conversationPermissionSchema.options];
    const asked = resolveOperationPicks(leaves, { picks: ['thread.read', 'thread.prompt'] });
    const wider = resolveOperationPicks(leaves, {
      picks: ['thread.read', 'thread.prompt', 'member.take'],
    });
    expect(narrowsOperations(asked, wider)).toBe(true);
    expect(narrowsOperations(wider, asked)).toBe(false);
    expect(resolveOperationPicks(leaves, { picks: ['thread.*'] })).toEqual({
      full: false,
      operations: ['thread.read', 'thread.prompt', 'thread.floor'],
    });
    expect(resolveOperationPicks(leaves, { picks: ['agent.*'] })).toEqual({
      full: false,
      operations: ['agent.instruct', 'agent.read', 'agent.act'],
    });
  });

  test('the act level is the highest held', () => {
    expect(conversationActLevel(held())).toBe('ask');
    expect(conversationActLevel(held('agent.instruct', 'member.wake'))).toBe('ask');
    expect(conversationActLevel(held('agent.read'))).toBe('read');
    expect(conversationActLevel(held('agent.act'))).toBe('full');
    expect(conversationActLevel(held('agent.read', 'agent.act'))).toBe('full');
  });
});

/** A real operations lens per kind, and a grant's `GrantLens` composed over it as Kingdom would. */
const document = { kind: 'scalar', type: 'String' } as const;
const archiveOperations = archiveOperationSchema.options;
const archiveBase = createTestOperationsLens(archiveOperations, 'ArchiveDocument', {
  id: document,
  projectId: document,
  title: document,
  content: document,
});
const githubOperations = githubOperationSchema.options;
const repositoryBase = createTestOperationsLens(githubOperations, 'RepositoryCall', {
  sha: document,
  message: document,
});

describe("refusals that stay about operations, read at each operation's branch", () => {
  const archive = (...chain: LensBody[]) => composeGrantLensChain(archiveBase, chain);
  const documents = (narrowing: ModelNarrowing) =>
    narrowRowModelOnEveryBranch(archiveOperations, 'ArchiveDocument', narrowing);
  const onlyChosen = documents({ where: { field: 'id', operator: 'in', value: ['x'] } });

  test('writing or deleting Archive sessions takes no lens', () => {
    expect(validateArchiveOperationLens('sessions.write', archive()).ok).toBe(true);
    expect(
      validateArchiveOperationLens(
        'sessions.write',
        archive(documents({ omits: ['title'] })),
      ).errors.map(({ message }) => message),
    ).toEqual(['Writing or deleting sessions takes no lens']);
  });

  test('Archive search needs content over every document', () => {
    expect(validateArchiveOperationLens('documents.search', archive()).ok).toBe(true);
    expect(
      validateArchiveOperationLens(
        'documents.search',
        archive(documents({ picks: ['content', 'title'] })),
      ).ok,
    ).toBe(true);
    expect(validateArchiveOperationLens('documents.search', archive(onlyChosen)).ok).toBe(false);
    expect(
      validateArchiveOperationLens('documents.search', archive(documents({ picks: ['title'] }))).ok,
    ).toBe(false);
    expect(
      validateArchiveOperationLens('documents.search', archive(documents({ omits: ['content'] })))
        .ok,
    ).toBe(false);
    expect(validateArchiveOperationLens('documents.read', archive(onlyChosen)).ok).toBe(true);
    expect(
      describeWhetherLensFiltersOperationRows(archive(onlyChosen).lens, 'documents.search'),
    ).toBe(true);
    expect(
      describeWhetherLensFiltersOperationRows(archive(documents({})).lens, 'documents.search'),
    ).toBe(false);
  });

  test('a narrowing of one branch leaves the others as they are; no lens leaves an operation off', () => {
    const readChosen = {
      root: {
        ...narrowEveryOperationBranch(archiveOperations),
        relations: {
          ...narrowEveryOperationBranch(archiveOperations).relations,
          documents: {
            relations: {
              read: { where: { field: 'id', operator: 'in', value: ['x'] } },
              search: {},
            },
          },
        },
      },
    } as LensBody;
    expect(validateArchiveOperationLens('documents.search', archive(readChosen)).ok).toBe(true);
    const readOnly = { root: narrowOperationBranch('documents.read', {}) } as LensBody;
    expect(validateArchiveOperationLens('documents.search', archive(readOnly)).ok).toBe(true);
    expect(lensVisit(archive(readOnly).lens, 'documents.search')?.model).toBe('ArchiveDocument');
    expect(lensVisit(archive(readOnly).lens, 'documents.read')?.model).toBe('ArchiveDocument');
    for (const hides of [
      { root: { relations: { documents: { omits: ['search'] } } } },
      { root: { omits: ['documents'] } },
    ])
      expect(() => archive(hides as LensBody)).toThrow(
        'A lens filters what an operation returns; it cannot leave an operation off',
      );
  });

  const projects = createTestOperationsLens(
    ['documents.read', 'documents.search'],
    'ArchiveDocument',
    {
      id: document,
      projectId: document,
    },
  );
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
    const lens = composeGrantLensChain(projects, [atLeaf]);
    expect(validateArchiveOperationLens('documents.read', lens).ok).toBe(true);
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
    const pinned = {
      root: {
        ...narrowEveryOperationBranch(githubOperations),
        where: conditionOverOperationRows('commits.read', {
          field: 'sha',
          operator: 'equals',
          value: 'a'.repeat(40),
        }),
      },
    } as LensBody;
    expect(() => repository(pinned)).toThrow(refusal);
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
    for (const operation of githubOperations) {
      expect(lensVisit(unticked.lens, operation)).not.toBeNull();
      expect(describeWhetherLensFiltersOperationRows(unticked.lens, operation)).toBe(false);
    }
    expect(validateRepositoryOperationLens('blobs.read', unticked).ok).toBe(true);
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
    const read = lensVisit(chained.lens, 'commits.read');
    expect(Object.keys(read?.fields ?? {})).toEqual(['sha']);
    expect(read?.whereClauses).toEqual([commitPin.where]);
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
    expect(narrowEveryOperationBranch(['thread.read'], () => ({ picks: ['id'] }))).toEqual({
      relations: { thread: { relations: { read: { picks: ['id'] } } } },
    });
  });

  test('an operations lens has a branch per operation; one that reads no rows has no leaf to turn on', () => {
    const operations = ['documents.read', 'sessions.delete'];
    const rowModel = (operation: string) =>
      operation === 'documents.read' ? 'ArchiveDocument' : undefined;
    const base = createOperationsLens({
      model: 'ArchiveLibraryOperation',
      operations,
      rowModel,
      rowModels: { ArchiveDocument: { id: document } },
    });
    expect(base.model).toBe('ArchiveLibraryOperation');
    expect(base.maps[operationsMapName]?.models).toEqual({
      ArchiveLibraryOperation: {
        fields: {
          documents: expect.objectContaining({ type: 'ArchiveLibraryOperation_documents' }),
          sessions: expect.objectContaining({ type: 'ArchiveLibraryOperation_sessions' }),
        },
      },
      ArchiveLibraryOperation_documents: {
        fields: { read: expect.objectContaining({ type: 'ArchiveDocument', isList: true }) },
      },
      ArchiveLibraryOperation_sessions: {
        fields: { delete: { kind: 'scalar', type: 'Boolean', isRequired: false } },
      },
      ArchiveDocument: { fields: { id: document } },
    });
    const generate = (catalog: string[], row = 'ArchiveDocument') =>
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
    expect(
      narrowRowModelOnEveryBranch(['documents.read'], 'ArchiveDocument', { picks: ['id'] }),
    ).toEqual({
      root: { relations: { documents: { relations: { read: {} } } } },
      mapDefaults: { operations: { models: { ArchiveDocument: { picks: ['id'] } } } },
    });
  });

  test('a grant row is refused over every operation it reaches, full meaning all of them', () => {
    expect(
      validateArchiveGrantLens({ full: false, operations: ['documents.read'] }, archive(onlyChosen))
        .ok,
    ).toBe(true);
    expect(
      validateArchiveGrantLens({ full: true }, archive(onlyChosen)).errors.map(
        ({ path, message }) => [path, message],
      ),
    ).toEqual([
      [
        'documents.search',
        'Search needs a lens that shows content and is not limited to chosen documents',
      ],
      ['sessions.write', 'Writing or deleting sessions takes no lens'],
      ['sessions.delete', 'Writing or deleting sessions takes no lens'],
    ]);
    expect(validateArchiveGrantLens({ full: true }, archive()).ok).toBe(true);
  });

  const repository = (...chain: LensBody[]) => composeGrantLensChain(repositoryBase, chain);
  const commits = (narrowing: ModelNarrowing) =>
    narrowRowModelOnEveryBranch(githubOperations, 'RepositoryCall', narrowing);
  const pinnedCommit = commits({
    where: { field: 'sha', operator: 'equals', value: 'a'.repeat(40) },
  });

  test('a repository grant pinned to commits reads only commits', () => {
    expect(validateRepositoryOperationLens('commits.read', repository(pinnedCommit)).ok).toBe(true);
    expect(validateRepositoryOperationLens('trees.read', repository()).ok).toBe(true);
    expect(
      validateRepositoryOperationLens('trees.read', repository(commits({ omits: ['message'] }))).ok,
    ).toBe(true);
    const pinnedMessage =
      'A grant pinned to commits or write targets cannot filter rows on this operation; use an unpinned grant';
    expect(validateRepositoryOperationLens('blobs.read', repository(pinnedCommit))).toEqual({
      ok: false,
      errors: [{ path: 'blobs.read', message: pinnedMessage, code: 'invalid_lens' }],
    });
    expect(
      validateRepositoryGrantLens(
        { full: false, operations: ['commits.read'] },
        repository(pinnedCommit),
      ).ok,
    ).toBe(true);
    expect(
      validateRepositoryGrantLens({ full: true }, repository(pinnedCommit)).errors.map(
        ({ path }) => path,
      ),
    ).toEqual(githubOperations.filter((operation) => operation !== 'commits.read'));
    expect(repositoryCallRows('commits.read', { objectId: 'a'.repeat(40) })).toEqual([
      { sha: 'a'.repeat(40) },
    ]);
    expect(
      repositoryCallRows('refs.create', { branch: 'oracle/x', objectId: 'a'.repeat(40) }),
    ).toEqual([{ branch: 'oracle/x' }]);
    expect(
      repositoryCallRows('commits.create', {
        branch: 'oracle/x',
        changes: [
          { path: 'docs/a.md', content: 'hi' },
          { path: 'docs/b.md', content: null },
        ],
      }),
    ).toEqual([
      { branch: 'oracle/x', path: 'docs/a.md' },
      { branch: 'oracle/x', path: 'docs/b.md' },
    ]);
    expect(repositoryCallRows('pulls.create', { head: 'oracle/x', base: 'main' })).toEqual([
      { head: 'oracle/x', base: 'main' },
    ]);
    expect(repositoryCallRows('pulls.read', { pullNumber: 1 })).toEqual([]);
  });

  test('write grants may narrow refs.create by branch, commits.create by branch/path, and pulls.create by head/base', () => {
    const stringField = { kind: 'scalar', type: 'String' } as const;
    const writeBase = createTestOperationsLens(githubOperations, 'RepositoryCall', {
      sha: stringField,
      branch: stringField,
      path: stringField,
      head: stringField,
      base: stringField,
    });
    const narrow = (body: LensBody) => composeGrantLensChain(writeBase, [body]);
    expect(
      validateRepositoryOperationLens(
        'refs.create',
        narrow({
          root: narrowOperationBranch('refs.create', {
            where: { field: 'branch', operator: 'startsWith', value: 'oracle/' },
          }),
        }),
      ).ok,
    ).toBe(true);
    expect(
      validateRepositoryOperationLens(
        'commits.create',
        narrow({
          root: narrowOperationBranch('commits.create', {
            where: {
              all: [
                { field: 'branch', operator: 'startsWith', value: 'oracle/' },
                { field: 'path', operator: 'startsWith', value: 'docs/' },
              ],
            },
          }),
        }),
      ).ok,
    ).toBe(true);
    expect(
      validateRepositoryOperationLens(
        'pulls.create',
        narrow({
          root: narrowOperationBranch('pulls.create', {
            where: {
              all: [
                { field: 'head', operator: 'startsWith', value: 'oracle/' },
                { field: 'base', operator: 'equals', value: 'main' },
              ],
            },
          }),
        }),
      ).ok,
    ).toBe(true);
    expect(
      validateRepositoryOperationLens(
        'commits.create',
        narrow({
          root: narrowOperationBranch('commits.create', {
            where: { field: 'sha', operator: 'equals', value: 'a'.repeat(40) },
          }),
        }),
      ).ok,
    ).toBe(false);
  });
});

test("rows sit at their operation's branch of the record a lens reads", () => {
  const rows = [threadRow('thread_1')];
  expect(nestRowsAtOperation('thread.read', rows)).toEqual({ thread: { read: rows } });
  expect(readRowsAtOperation(nestRowsAtOperation('thread.read', rows), 'thread.read')).toEqual(
    rows,
  );
  expect(readRowsAtOperation({ thread: {} }, 'thread.read')).toEqual([]);
  expect(
    conditionOverOperationRows('documents.read', { field: 'id', operator: 'equals', value: 'x' }),
  ).toEqual({
    field: 'documents.read',
    arrayOperator: 'any',
    condition: { field: 'id', operator: 'equals', value: 'x' },
  });
});

test('the rows a where is evaluated over', () => {
  expect(threadRow('thread_1')).toEqual({ id: 'thread_1' });
  expect(() => threadRow('a:b')).toThrow();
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
