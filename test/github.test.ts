import { describe, expect, test } from 'bun:test';
import { Operator } from '@inixiative/json-rules';
import {
  accessInputSchema,
  composeGrantLensChain,
  createOperationsLens,
  declaredOperationSchema,
  githubInputSchemas,
  githubOperationNames,
  githubOperationSchema,
  narrowEveryOperationBranch,
  operationInputFromAccess,
  operationInputKeys,
  operationsMapName,
  validateRepositoryGrantLens,
} from '../src';

const a = 'a'.repeat(40);
const resourceId = Bun.randomUUIDv7();

describe('the GitHub repository contract', () => {
  test('declares object reads, PR reads, and docs-PR writes, each named with typed inputs', () => {
    expect(githubOperationSchema.options).toEqual([
      'commits.read',
      'trees.read',
      'blobs.read',
      'pulls.read',
      'pulls.commits.read',
      'pulls.reviews.read',
      'pulls.reviewThreads.read',
      'issues.read',
      'issues.comments.read',
      'trees.create',
      'commits.create',
      'refs.create',
      'pulls.create',
      'git.fetchToken.create',
    ]);
    for (const operation of githubOperationSchema.options) {
      expect(declaredOperationSchema.options).toContain(operation);
      expect(githubOperationNames[operation].length).toBeGreaterThan(0);
      expect(githubInputSchemas[operation]).toBeDefined();
    }
    for (const operation of ['commits.read', 'trees.read', 'blobs.read'] as const)
      expect(operationInputKeys(operation)).toEqual(['objectId']);
    expect(operationInputKeys('pulls.read')).toEqual(['pullNumber']);
    expect(operationInputKeys('pulls.commits.read')).toEqual(['pullNumber', 'cursor']);
    expect(operationInputKeys('pulls.reviews.read')).toEqual(['pullNumber', 'cursor']);
    expect(operationInputKeys('pulls.reviewThreads.read')).toEqual(['pullNumber', 'cursor']);
    expect(operationInputKeys('issues.read')).toEqual(['issueNumber']);
    expect(operationInputKeys('issues.comments.read')).toEqual(['issueNumber', 'cursor']);
    expect(operationInputKeys('trees.create')).toEqual(['baseTree', 'treeEntries']);
    expect(operationInputKeys('commits.create')).toEqual(['message', 'tree', 'parents']);
    expect(operationInputKeys('refs.create')).toEqual(['ref', 'objectId']);
    expect(operationInputKeys('pulls.create')).toEqual(['title', 'body', 'head', 'base', 'draft']);
  });

  test('the object id is required, lowercase and 40 hexadecimal characters', () => {
    expect(
      operationInputFromAccess('blobs.read', accessInputSchema.parse({ resourceId, objectId: a })),
    ).toMatchObject({ success: true, data: { objectId: a } });
    expect(
      operationInputFromAccess('trees.read', accessInputSchema.parse({ resourceId })).success,
    ).toBe(false);
    for (const objectId of ['main', 'A'.repeat(40), 'a'.repeat(64), '../secret'])
      expect(accessInputSchema.safeParse({ resourceId, objectId }).success).toBe(false);
  });

  test('docs-PR write inputs reject unsafe branch refs, branch names, reserved git paths and oversized payloads', () => {
    expect(
      operationInputFromAccess(
        'refs.create',
        accessInputSchema.parse({ resourceId, ref: 'refs/heads/oracle/docs-update', objectId: a }),
      ),
    ).toMatchObject({ success: true, data: { ref: 'refs/heads/oracle/docs-update', objectId: a } });
    for (const ref of [
      'refs/tags/v1',
      'refs/heads/../main',
      'refs/heads/a//b',
      'refs/heads/x.lock',
      'refs/heads/a.lock/b',
      'refs/heads/@',
      'refs/heads/HEAD',
      'refs/heads/%2e%2e',
      'refs/heads/a#b',
    ])
      expect(accessInputSchema.safeParse({ resourceId, ref }).success).toBe(false);
    for (const head of ['../main', '.hidden', 'branch.lock', 'a.lock/b', 'a b', '@', 'HEAD'])
      expect(accessInputSchema.safeParse({ resourceId, head }).success).toBe(false);
    expect(
      operationInputFromAccess(
        'trees.create',
        accessInputSchema.parse({
          resourceId,
          baseTree: a,
          treeEntries: [{ path: 'docs/guide.md', content: '# Guide\n' }],
        }),
      ),
    ).toMatchObject({
      success: true,
      data: {
        baseTree: a,
        treeEntries: [{ path: 'docs/guide.md', mode: '100644', content: '# Guide\n' }],
      },
    });
    for (const path of [
      '/etc/passwd',
      '../outside.md',
      'docs/./a.md',
      'docs\\a.md',
      '.git/config',
      '.GIT/config',
      'a/.git/hooks/pre-commit',
      '.git./config',
      'git~1/config',
      '.gitmodules',
      '.github/workflows/ci.yml',
      '.GitHub/Workflows/pwn.yml',
      'a\u0001b',
      'a\u202eb.md',
    ])
      expect(
        accessInputSchema.safeParse({
          resourceId,
          treeEntries: [{ path, content: 'x' }],
        }).success,
      ).toBe(false);
    expect(
      accessInputSchema.safeParse({
        resourceId,
        treeEntries: [{ path: 'docs/a.md', mode: '100755', content: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      accessInputSchema.safeParse({
        resourceId,
        treeEntries: Array.from({ length: 5 }, (_, i) => ({
          path: `docs/big-${i}.md`,
          content: 'x'.repeat(110_000),
        })),
      }).success,
    ).toBe(false);
  });

  test('per-operation row models refuse commit pins on other ops while allowing read+docs-write grants', () => {
    const str = { kind: 'scalar' as const, type: 'String' as const, isRequired: true };
    const rowModels = {
      RepositoryCall: {},
      RepositoryCommitCall: { sha: str },
      RepositoryTreeEntryCall: { path: str },
      RepositoryRefCall: { ref: str },
      RepositoryPullCall: { head: str, base: str },
    };
    const perOp: Partial<Record<string, keyof typeof rowModels>> = {
      'commits.read': 'RepositoryCommitCall',
      'trees.create': 'RepositoryTreeEntryCall',
      'refs.create': 'RepositoryRefCall',
      'pulls.create': 'RepositoryPullCall',
    };
    const base = createOperationsLens({
      model: 'GithubRepositoryOperation',
      operations: githubOperationSchema.options,
      rowModel: (op) => perOp[op] ?? 'RepositoryCall',
      rowModels,
    });
    const root = narrowEveryOperationBranch(githubOperationSchema.options);

    const commitPinned = composeGrantLensChain(base, [
      {
        root,
        mapDefaults: {
          [operationsMapName]: {
            models: {
              RepositoryCommitCall: { where: { field: 'sha', operator: Operator.in, value: [a] } },
            },
          },
        },
      },
    ]);
    expect(
      validateRepositoryGrantLens({ full: false, operations: ['commits.read'] }, commitPinned).ok,
    ).toBe(true);
    expect(
      validateRepositoryGrantLens({ full: false, operations: ['trees.read'] }, commitPinned).ok,
    ).toBe(false);

    const oracleDocsGrant = composeGrantLensChain(base, [
      {
        root,
        mapDefaults: {
          [operationsMapName]: {
            models: {
              RepositoryTreeEntryCall: {
                where: { field: 'path', operator: Operator.startsWith, value: 'docs/' },
              },
              RepositoryRefCall: {
                where: { field: 'ref', operator: Operator.startsWith, value: 'refs/heads/oracle/' },
              },
              RepositoryPullCall: {
                where: { field: 'head', operator: Operator.startsWith, value: 'oracle/' },
              },
            },
          },
        },
      },
    ]);
    expect(
      validateRepositoryGrantLens(
        { full: false, operations: githubOperationSchema.options },
        oracleDocsGrant,
      ).ok,
    ).toBe(true);
  });
});
