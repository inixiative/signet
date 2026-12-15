import { describe, expect, test } from 'bun:test';
import {
  type Lens,
  type LensNarrowing,
  type ModelNarrowing,
  validateNarrowing,
  validateRuleInLens,
} from '@inixiative/json-rules';
import {
  accessInputSchema,
  archiveFieldSchema,
  archiveInputSchemas,
  archiveOperationNames,
  archiveOperationSchema,
  archiveSourceOperations,
  catalogOperationInputFields,
  chorusOperationNames,
  chorusOperationSchema,
  conditionOverArchiveCallFilters,
  declaredOperationSchema,
  githubOperationNames,
  githubOperationSchema,
  narrowOperationBranch,
  narrowRowModelOnEveryBranch,
  narrowToArchiveCallFields,
  operationInputFromAccess,
  operationInputKeys,
  operationInputSchemas,
  subscriptionOperationNames,
  subscriptionOperationSchema,
  threadOperationNames,
  threadOperationSchema,
  validateArchiveOperationLens,
} from '../src';
import { createTestOperationsLens } from './createTestOperationsLens';

const a = 'a'.repeat(64);
const resourceId = Bun.randomUUIDv7();

describe('the Archive operation contract', () => {
  test('declares five operations, each named and with its input', () => {
    expect(archiveOperationSchema.options).toEqual([
      'documents.read',
      'documents.entries.read',
      'documents.search',
      'sessions.write',
      'sessions.delete',
    ]);
    for (const operation of archiveOperationSchema.options) {
      expect(archiveOperationNames[operation].length).toBeGreaterThan(0);
      expect(archiveInputSchemas[operation]).toBeDefined();
    }
    expect(archiveSourceOperations).toEqual(['sessions.write', 'sessions.delete']);
  });

  test('operation names are unique across contracts, and every declared one is named', () => {
    const groups: readonly (readonly string[])[] = [
      threadOperationSchema.options,
      chorusOperationSchema.options,
      archiveOperationSchema.options,
      githubOperationSchema.options,
      subscriptionOperationSchema.options,
    ];
    const all = groups.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(declaredOperationSchema.options).toHaveLength(all.length);
    const names: Record<string, string> = {
      ...threadOperationNames,
      ...chorusOperationNames,
      ...archiveOperationNames,
      ...githubOperationNames,
      ...subscriptionOperationNames,
    };
    for (const operation of declaredOperationSchema.options) {
      expect(names[operation]).toBeDefined();
      expect(operationInputSchemas[operation]).toBeDefined();
    }
  });

  test('every input key an operation takes travels in access/execute, with no orphan or colliding catalog keys', () => {
    const declaredKeys = new Set<string>(['resourceId', 'limit']);
    for (const operation of declaredOperationSchema.options)
      for (const key of operationInputKeys(operation)) {
        expect(Object.keys(accessInputSchema.shape)).toContain(key);
        declaredKeys.add(key);
      }
    const catalogKeys = Object.keys(catalogOperationInputFields);
    for (const key of catalogKeys) expect(declaredKeys.has(key)).toBe(false);
    const used = new Set<string>([...declaredKeys, ...catalogKeys]);
    const orphans = Object.keys(accessInputSchema.shape).filter((key) => !used.has(key));
    expect(orphans).toEqual([]);
    expect(operationInputKeys('documents.read')).toEqual([
      'documentId',
      'fields',
      'cursor',
      'projectId',
      'tag',
    ]);
    expect(operationInputKeys('documents.entries.read')).toEqual([
      'documentId',
      'revision',
      'cursor',
    ]);
    expect(operationInputKeys('documents.search')).toEqual([
      'query',
      'budget',
      'fields',
      'cursor',
      'projectId',
      'tag',
    ]);
    expect(operationInputKeys('sessions.write')).toEqual(['snapshot', 'previousDigest', 'restore']);
    expect(operationInputKeys('sessions.delete')).toEqual(['documentId']);
  });

  test('the input is exactly the operation’s, and required keys are required', () => {
    const write = operationInputFromAccess(
      'sessions.write',
      accessInputSchema.parse({ resourceId, snapshot: { title: 'x' }, previousDigest: null }),
    );
    expect(write).toMatchObject({
      success: true,
      data: { snapshot: { title: 'x' }, previousDigest: null },
    });
    expect(
      operationInputFromAccess('sessions.write', accessInputSchema.parse({ resourceId })).success,
    ).toBe(false);
    expect(
      operationInputFromAccess(
        'sessions.write',
        accessInputSchema.parse({ resourceId, snapshot: { title: 'x' }, restore: true }),
      ),
    ).toMatchObject({ success: true, data: { snapshot: { title: 'x' }, restore: true } });
    expect(accessInputSchema.safeParse({ resourceId, restore: 'yes' }).success).toBe(false);
    expect(
      operationInputFromAccess(
        'documents.read',
        accessInputSchema.parse({ resourceId, restore: true }),
      ),
    ).toMatchObject({ success: true, data: {} });
    expect(
      operationInputFromAccess('sessions.delete', accessInputSchema.parse({ resourceId })).success,
    ).toBe(false);
    expect(
      operationInputFromAccess(
        'sessions.delete',
        accessInputSchema.parse({ resourceId, documentId: a, query: 'ignored' }),
      ),
    ).toMatchObject({ success: true, data: { documentId: a } });
    expect(
      operationInputFromAccess('documents.read', accessInputSchema.parse({ resourceId })).success,
    ).toBe(true);
  });
});

describe('an Archive call, gated by json-rules against the grant lens at its operation', () => {
  const text = { kind: 'scalar', type: 'String' } as const;
  const operations = archiveOperationSchema.options;
  const base = createTestOperationsLens(operations, 'ArchiveDocument', {
    id: text,
    title: text,
    content: text,
    tags: { ...text, isList: true },
    projectId: text,
    revision: { kind: 'scalar', type: 'Int' },
    digest: text,
    references: { kind: 'scalar', type: 'Json' },
  });
  const narrowed = (narrowing: ModelNarrowing): LensNarrowing => ({
    parent: base,
    ...narrowRowModelOnEveryBranch(operations, 'ArchiveDocument', narrowing),
  });
  const hidesProject = narrowed({ omits: ['projectId'] });
  const hidesTags = narrowed({ omits: ['tags'] });
  const every = narrowed({});
  const refused = (result: { ok: boolean; errors: { code: string }[] }) =>
    result.ok ? null : result.errors[0]!.code;
  const filters = (operation: 'documents.search', input: object, lens: Lens | LensNarrowing) => {
    const condition = conditionOverArchiveCallFilters(operation, input);
    return condition === undefined ? null : refused(validateRuleInLens(condition, lens));
  };

  test('a search may not filter on a field the lens hides: that would say who carries it', () => {
    expect(filters('documents.search', { projectId: 'zealot' }, hidesProject)).toBe('not_in_lens');
    expect(filters('documents.search', { tag: 'route:userevidence' }, hidesTags)).toBe(
      'not_in_lens',
    );
    expect(filters('documents.search', { tag: 'x' }, hidesProject)).toBeNull();
    expect(filters('documents.search', { projectId: 'x', tag: 'y' }, every)).toBeNull();
    expect(conditionOverArchiveCallFilters('documents.search', { query: 'x' })).toBeUndefined();
  });

  test('a call may not ask for a field the lens hides', () => {
    const asked = narrowToArchiveCallFields('documents.read', { fields: ['title', 'tags'] })!;
    expect(refused(validateNarrowing({ parent: hidesTags, ...asked }))).toBe('not_visible');
    const ok = narrowToArchiveCallFields('documents.read', { fields: ['title'] })!;
    expect(validateNarrowing({ parent: hidesTags, ...ok }).ok).toBe(true);
    expect(narrowToArchiveCallFields('documents.read', {})).toBeUndefined();
  });

  test("a call's filter and fields sit at its own operation's branch", () => {
    const readOnly: LensNarrowing = {
      parent: base,
      root: narrowOperationBranch('documents.read', { omits: ['tags'] }),
    };
    expect(filters('documents.search', { tag: 'x' }, readOnly)).toBe('not_in_lens');
    expect(
      refused(
        validateRuleInLens(
          conditionOverArchiveCallFilters('documents.search', { tag: 'x' })!,
          every,
        ),
      ),
    ).toBeNull();
    expect(narrowToArchiveCallFields('documents.search', { fields: ['title'] })).toEqual({
      root: { relations: { documents: { relations: { search: { picks: ['title'] } } } } },
    });
  });

  test('projectId, revision, digest and references are Archive fields a lens can show or hide', () => {
    expect(archiveFieldSchema.options).toEqual(
      expect.arrayContaining(['projectId', 'revision', 'digest', 'references']),
    );
    const hidesRevision = narrowed({ omits: ['revision'] });
    const hidesReferences = narrowed({ omits: ['references'] });
    expect(
      refused(
        validateRuleInLens(
          conditionOverArchiveCallFilters('documents.entries.read', {
            documentId: a,
            revision: 2,
          })!,
          hidesRevision,
        ),
      ),
    ).toBe('not_in_lens');
    expect(
      validateRuleInLens(
        conditionOverArchiveCallFilters('documents.entries.read', {
          documentId: a,
          revision: 2,
        })!,
        every,
      ).ok,
    ).toBe(true);
    expect(
      refused(
        validateNarrowing({
          parent: hidesReferences,
          ...narrowToArchiveCallFields('documents.read', { fields: ['references'] })!,
        }),
      ),
    ).toBe('not_visible');
  });

  test('documents.entries.read requires a lens that shows content', () => {
    const hidesContent = narrowed({ omits: ['content'] });
    expect(
      validateArchiveOperationLens('documents.entries.read', {
        narrowed: true,
        lens: hidesContent,
      }).ok,
    ).toBe(false);
    expect(
      validateArchiveOperationLens('documents.entries.read', {
        narrowed: true,
        lens: every,
      }).ok,
    ).toBe(true);
  });
});
