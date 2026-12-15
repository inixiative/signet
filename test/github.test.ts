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
      'refs.create',
      'commits.create',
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
    expect(operationInputKeys('refs.create')).toEqual(['branch', 'objectId']);
    expect(operationInputKeys('commits.create')).toEqual([
      'branch',
      'expectedHeadSha',
      'message',
      'changes',
    ]);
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

  test('write inputs reject unsafe branch names, reserved git paths, duplicate paths, blank headlines and oversized payloads', () => {
    expect(
      operationInputFromAccess(
        'refs.create',
        accessInputSchema.parse({ resourceId, branch: 'oracle/docs-update', objectId: a }),
      ),
    ).toMatchObject({
      success: true,
      data: { branch: 'oracle/docs-update', objectId: a },
    });
    for (const branch of [
      '../main',
      '.hidden',
      'a//b',
      'branch.lock',
      'a.lock/b',
      'a b',
      '@',
      'HEAD',
      'refs/heads/main',
      '%2e%2e',
      'a#b',
    ]) {
      expect(accessInputSchema.safeParse({ resourceId, branch }).success).toBe(false);
      expect(accessInputSchema.safeParse({ resourceId, head: branch }).success).toBe(false);
    }
    expect(
      operationInputFromAccess(
        'commits.create',
        accessInputSchema.parse({
          resourceId,
          branch: 'oracle/docs-update',
          expectedHeadSha: a,
          message: 'docs: update guide',
          changes: [{ path: 'docs/guide.md', content: '# Guide\n' }],
        }),
      ),
    ).toMatchObject({
      success: true,
      data: {
        branch: 'oracle/docs-update',
        expectedHeadSha: a,
        message: 'docs: update guide',
        changes: [{ path: 'docs/guide.md', content: '# Guide\n' }],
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
      'CODEOWNERS',
      '.github/CODEOWNERS',
      'docs/CODEOWNERS',
      'docs/codeowners',
      'a\u0001b',
      'a\u202eb.md',
    ])
      expect(
        accessInputSchema.safeParse({
          resourceId,
          changes: [{ path, content: 'x' }],
        }).success,
      ).toBe(false);
    expect(
      accessInputSchema.safeParse({
        resourceId,
        changes: [
          { path: 'docs/a.md', content: 'x' },
          { path: 'docs/a.md', content: null },
        ],
      }).success,
    ).toBe(false);
    expect(
      accessInputSchema.safeParse({
        resourceId,
        message: '   \nbody only',
      }).success,
    ).toBe(false);
    expect(
      accessInputSchema.safeParse({
        resourceId,
        changes: Array.from({ length: 5 }, (_, i) => ({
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
      RepositoryRefCall: { branch: str },
      RepositoryFileChangeCall: { branch: str, path: str },
      RepositoryPullCall: { head: str, base: str },
    };
    const perOp: Partial<Record<string, keyof typeof rowModels>> = {
      'commits.read': 'RepositoryCommitCall',
      'refs.create': 'RepositoryRefCall',
      'commits.create': 'RepositoryFileChangeCall',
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
              RepositoryRefCall: {
                where: { field: 'branch', operator: Operator.startsWith, value: 'oracle/' },
              },
              RepositoryFileChangeCall: {
                where: {
                  all: [
                    { field: 'branch', operator: Operator.startsWith, value: 'oracle/' },
                    { field: 'path', operator: Operator.startsWith, value: 'docs/' },
                  ],
                },
              },
              RepositoryPullCall: {
                where: {
                  all: [
                    { field: 'head', operator: Operator.startsWith, value: 'oracle/' },
                    { field: 'base', operator: Operator.equals, value: 'main' },
                  ],
                },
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
