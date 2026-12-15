import { lensVisit, listFields, type ValidationResult } from '@inixiative/json-rules';
import { z } from 'zod';
import { describeWhetherLensFiltersOperationRows, type GrantLens } from './lens';
import { cursorSchema, type OperationScope, validateOperationsInScope } from './operations';

/**
 * GitHub repositories (Kingdom `docs/OPERATOR-ACCESS.md` §9). A GitHub integration is one GitHub
 * account; each repository it reaches is a `repository` resource, named `owner/name`. Kingdom admits
 * each call through a Signet and reads or writes the repository with the integration's credential.
 * Row-filterable operations carry typed call rows (`repositoryCallRows`) so a Signet lens can pin
 * exact commit SHAs (`commits.read`: `{ sha }`), new branch refs (`refs.create`: `{ branch }`),
 * file commits on a branch (`commits.create`: `{ branch, path }`), or PR branch targets
 * (`pulls.create`: `{ head, base }`). Every write operation is a single atomic GitHub API call
 * carrying explicit branch and path fields directly so composed Signet lenses enforce branch- and
 * path-scoped writes without cutouts.
 */
export const repositoryResourceKind = 'repository';

/** A Git object id: an immutable commit, tree or blob SHA-1. */
export const gitObjectIdSchema = z.string().regex(/^[a-f0-9]{40}$/);

const BIDI_OR_FORMAT = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const hasControlOrBidi = (text: string, rejectSpace = false): boolean => {
  if (BIDI_OR_FORMAT.test(text)) return true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((rejectSpace ? code <= 0x20 : code <= 0x1f) || code === 0x7f) return true;
  }
  return false;
};

const isSafeGitBranchName = (name: string): boolean => {
  if (name === '@' || name === 'HEAD' || name.endsWith('.') || name.startsWith('refs/'))
    return false;
  if (name.includes('..') || name.includes('@{')) return false;
  if (/[~^:?*[\\#%$]/.test(name) || hasControlOrBidi(name, true)) return false;
  return name
    .split('/')
    .every(
      (segment) => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'),
    );
};

export const gitBranchNameSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(isSafeGitBranchName, 'Invalid Git branch name');

const isReservedGitSegment = (segment: string): boolean => {
  const normalized = segment.toLowerCase().replace(/\.+$/, '');
  return normalized === '.git' || normalized === '.gitmodules' || /^git~\d+$/.test(normalized);
};

const isCodeownersPath = (segments: readonly string[]): boolean => {
  const first = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();
  if (segments.length === 1) return first === 'codeowners';
  if (segments.length === 2)
    return (first === '.github' || first === 'docs') && second === 'codeowners';
  return false;
};

const isSafeRepositoryFilePath = (path: string): boolean => {
  if (path.includes('\\') || hasControlOrBidi(path)) return false;
  const segments = path.split('/');
  if (
    isCodeownersPath(segments) ||
    (segments.length >= 2 &&
      segments[0]?.toLowerCase() === '.github' &&
      segments[1]?.toLowerCase() === 'workflows')
  )
    return false;
  return segments.every(
    (segment) =>
      segment.length > 0 && segment !== '.' && segment !== '..' && !isReservedGitSegment(segment),
  );
};

const gitFileChangeSchema = z.strictObject({
  path: z.string().min(1).max(512).refine(isSafeRepositoryFilePath, 'Invalid repository file path'),
  /** UTF-8 file content to write, or `null` to delete the path from the branch. */
  content: z.string().max(120_000).nullable(),
});
const gitFileChangesSchema = z
  .array(gitFileChangeSchema)
  .min(1)
  .max(50)
  .refine(
    (changes) => new Set(changes.map((change) => change.path)).size === changes.length,
    'File changes must not repeat a path',
  )
  .refine(
    (changes) => changes.reduce((sum, change) => sum + (change.content?.length ?? 0), 0) <= 512_000,
    'File changes exceed 512 KB total content limit',
  );
const gitCommitMessageSchema = z
  .string()
  .min(1)
  .max(4000)
  .refine(
    (value) => (value.split('\n')[0]?.trim().length ?? 0) > 0,
    'Commit message headline must not be blank',
  );
const githubNumberSchema = z.number().int().positive();

/** The operations a `repository` resource declares in `@inixiative/signet`. */
export const githubOperationSchema = z.enum([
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
export type GithubOperation = z.infer<typeof githubOperationSchema>;

export const githubOperationNames: Record<GithubOperation, string> = {
  'commits.read': 'Read an immutable repository commit',
  'trees.read': 'Read an immutable repository tree',
  'blobs.read': 'Read an immutable repository file',
  'pulls.read': 'Read a pull request',
  'pulls.commits.read': 'Read commits on a pull request',
  'pulls.reviews.read': 'Read reviews on a pull request',
  'pulls.reviewThreads.read': 'Read review threads and inline comments on a pull request',
  'issues.read': 'Read a repository issue and its edit history',
  'issues.comments.read': 'Read comments on a repository issue or pull request',
  'refs.create': 'Create a new branch reference',
  'commits.create': 'Commit file changes directly onto a branch',
  'pulls.create': 'Open a pull request',
  'git.fetchToken.create': 'Mint a short-lived read-only Git fetch token for this repository',
};

/**
 * The input each repository operation takes. `access/execute` carries the same fields beside
 * `resourceId` and `limit` (`accessInputSchema`).
 */
export const githubInputSchemas = {
  'commits.read': z.strictObject({ objectId: gitObjectIdSchema }),
  'trees.read': z.strictObject({ objectId: gitObjectIdSchema }),
  'blobs.read': z.strictObject({ objectId: gitObjectIdSchema }),
  'pulls.read': z.strictObject({ pullNumber: githubNumberSchema }),
  'pulls.commits.read': z.strictObject({
    pullNumber: githubNumberSchema,
    cursor: cursorSchema.optional(),
  }),
  'pulls.reviews.read': z.strictObject({
    pullNumber: githubNumberSchema,
    cursor: cursorSchema.optional(),
  }),
  'pulls.reviewThreads.read': z.strictObject({
    pullNumber: githubNumberSchema,
    cursor: cursorSchema.optional(),
  }),
  'issues.read': z.strictObject({ issueNumber: githubNumberSchema }),
  'issues.comments.read': z.strictObject({
    issueNumber: githubNumberSchema,
    cursor: cursorSchema.optional(),
  }),
  'refs.create': z.strictObject({
    branch: gitBranchNameSchema,
    objectId: gitObjectIdSchema,
  }),
  'commits.create': z.strictObject({
    branch: gitBranchNameSchema,
    expectedHeadSha: gitObjectIdSchema,
    message: gitCommitMessageSchema,
    changes: gitFileChangesSchema,
  }),
  'pulls.create': z.strictObject({
    title: z.string().min(1).max(256),
    body: z.string().max(65536).optional(),
    head: gitBranchNameSchema,
    base: gitBranchNameSchema,
    draft: z.boolean().optional(),
  }),
  'git.fetchToken.create': z.strictObject({}),
} as const satisfies Record<GithubOperation, z.ZodObject>;

const repositoryFilterableFields: Partial<Record<GithubOperation, readonly string[]>> = {
  'commits.read': ['sha'],
  'refs.create': ['branch'],
  'commits.create': ['branch', 'path'],
  'pulls.create': ['head', 'base'],
};

const unpinnedMessage =
  'A grant pinned to commits or write targets cannot filter rows on this operation; use an unpinned grant';

/**
 * Whether a grant of `operation` can carry its lens, read at its own branch, as json-rules
 * validators answer: `{ ok, errors }`.
 */
export const validateRepositoryOperationLens = (
  operation: GithubOperation,
  grant: GrantLens,
): ValidationResult => {
  if (
    operation !== 'commits.read' &&
    describeWhetherLensFiltersOperationRows(grant.lens, 'commits.read')
  )
    return {
      ok: false,
      errors: [{ path: operation, message: unpinnedMessage, code: 'invalid_lens' }],
    };
  if (!describeWhetherLensFiltersOperationRows(grant.lens, operation))
    return { ok: true, errors: [] };
  const allowed = repositoryFilterableFields[operation];
  const visit = lensVisit(grant.lens, operation);
  const valid = Boolean(
    allowed &&
      visit &&
      visit.whereClauses.length > 0 &&
      visit.whereClauses.flatMap(listFields).every((field) => allowed.includes(field)),
  );
  if (valid) return { ok: true, errors: [] };
  const message =
    allowed && visit && visit.whereClauses.length > 0
      ? `Filtering ${operation} may only reference ${allowed.join(', ')}`
      : unpinnedMessage;
  return { ok: false, errors: [{ path: operation, message, code: 'invalid_lens' }] };
};

/** `validateRepositoryOperationLens` over every operation a grant row reaches, `full` meaning all of them. */
export const validateRepositoryGrantLens = (scope: OperationScope, grant: GrantLens) =>
  validateOperationsInScope(scope, githubOperationSchema.options, (operation) =>
    validateRepositoryOperationLens(operation, grant),
  );

/**
 * Every call row a repository operation must pass through its branch of a Signet grant lens.
 * Kingdom must project every returned row and refuse the entire call if any row fails.
 * Operations that do not support row-level filtering return an empty list.
 */
export const repositoryCallRows = (
  operation: string,
  input: Record<string, unknown>,
): Record<string, unknown>[] => {
  switch (operation) {
    case 'commits.read':
      return [{ sha: String(input.objectId ?? '') }];
    case 'refs.create':
      return [{ branch: String(input.branch ?? '') }];
    case 'commits.create': {
      const branch = String(input.branch ?? '');
      const changes = Array.isArray(input.changes) ? input.changes : [];
      return changes.length > 0
        ? changes.map((change) => ({
            branch,
            path:
              change && typeof change === 'object' && 'path' in change
                ? String((change as { path: unknown }).path ?? '')
                : '',
          }))
        : [{ branch, path: '' }];
    }
    case 'pulls.create':
      return [{ head: String(input.head ?? ''), base: String(input.base ?? '') }];
    default:
      return [];
  }
};
