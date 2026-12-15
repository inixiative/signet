import { lensVisit, listFields, type ValidationResult } from '@inixiative/json-rules';
import { z } from 'zod';
import { describeWhetherLensFiltersOperationRows, type GrantLens } from './lens';
import { cursorSchema, type OperationScope, validateOperationsInScope } from './operations';

/**
 * GitHub repositories (Kingdom `docs/OPERATOR-ACCESS.md` §9). A GitHub integration is one GitHub
 * account; each repository it reaches is a `repository` resource, named `owner/name`. Kingdom admits
 * each call through a Signet and reads or writes the repository with the integration's credential.
 * Row-filterable operations carry typed call rows (`repositoryCallRows`) so a Signet lens can pin
 * exact commit SHAs (`commits.read`: `{ sha }`), writable paths (`trees.create`: `{ path }`),
 * branch refs (`refs.create`: `{ ref }`), or PR branch targets (`pulls.create`: `{ head, base }`).
 *
 * Note: a `trees.create` `path` pin constrains the entries written in that tree call (not
 * `baseTree`), so a PR still relies on human review to verify base-branch diff scope.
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
  if (name === '@' || name === 'HEAD' || name.endsWith('.')) return false;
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

export const gitBranchRefSchema = z
  .string()
  .refine(
    (ref) =>
      ref.startsWith('refs/heads/') &&
      gitBranchNameSchema.safeParse(ref.slice('refs/heads/'.length)).success,
    'Branch ref must be refs/heads/<branch>',
  );

const isReservedGitSegment = (segment: string): boolean => {
  const normalized = segment.toLowerCase().replace(/\.+$/, '');
  return normalized === '.git' || normalized === '.gitmodules' || /^git~\d+$/.test(normalized);
};

const isSafeRepositoryFilePath = (path: string): boolean => {
  if (path.includes('\\') || hasControlOrBidi(path)) return false;
  const segments = path.split('/');
  if (
    segments.length >= 2 &&
    segments[0]?.toLowerCase() === '.github' &&
    segments[1]?.toLowerCase() === 'workflows'
  )
    return false;
  return segments.every(
    (segment) =>
      segment.length > 0 && segment !== '.' && segment !== '..' && !isReservedGitSegment(segment),
  );
};

const gitTreeCreateEntrySchema = z.strictObject({
  path: z.string().min(1).max(512).refine(isSafeRepositoryFilePath, 'Invalid repository file path'),
  mode: z.literal('100644').default('100644'),
  /** UTF-8 file content to write, or `null` to delete the path from `baseTree`. */
  content: z.string().max(120_000).nullable(),
});
const gitTreeCreateEntriesSchema = z
  .array(gitTreeCreateEntrySchema)
  .min(1)
  .max(50)
  .refine(
    (entries) => entries.reduce((sum, entry) => sum + (entry.content?.length ?? 0), 0) <= 512_000,
    'Tree entries exceed 512 KB total content limit',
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
  'trees.create',
  'commits.create',
  'refs.create',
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
  'trees.create': 'Create a Git tree over a base tree',
  'commits.create': 'Create a Git commit object',
  'refs.create': 'Create a new branch reference',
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
  'trees.create': z.strictObject({
    baseTree: gitObjectIdSchema,
    treeEntries: gitTreeCreateEntriesSchema,
  }),
  'commits.create': z.strictObject({
    message: z.string().min(1).max(4000),
    tree: gitObjectIdSchema,
    parents: z.array(gitObjectIdSchema).min(1).max(2),
  }),
  'refs.create': z.strictObject({
    ref: gitBranchRefSchema,
    objectId: gitObjectIdSchema,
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
  'trees.create': ['path'],
  'refs.create': ['ref'],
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
    case 'trees.create': {
      const entries = Array.isArray(input.treeEntries) ? input.treeEntries : [];
      return entries.length > 0
        ? entries.map((entry) => ({
            path:
              entry && typeof entry === 'object' && 'path' in entry
                ? String((entry as { path: unknown }).path ?? '')
                : '',
          }))
        : [{ path: '' }];
    }
    case 'refs.create':
      return [{ ref: String(input.ref ?? '') }];
    case 'pulls.create':
      return [{ head: String(input.head ?? ''), base: String(input.base ?? '') }];
    default:
      return [];
  }
};
