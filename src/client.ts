import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  type AccessRequestInput,
  accessResultSchema,
  accessTokenPattern,
  collectedSignetSchema,
  type EntitlementChangeRequest,
  entitlementChangeResponseSchema,
  type InstallationKind,
  nonceSchema,
  ownerRefSchema,
  parseInstallationInquiries,
  parseInstallationSignets,
  parseSignetDescription,
  publicClientKeySchema,
  type RegistrationRequest,
  registerInstallationResponseSchema,
  renewalCredentialPattern,
  requestRegistrationResponseSchema,
  type SignetRequestResponse,
  signetCredentialsSchema,
  signetKeySchema,
  signetLifecycleSchema,
  signetProposalSchema,
  signetRequestResponseSchema,
  signetSocketAction,
} from './contracts';
import { readPrivateJson, writePrivateJson } from './files';
import { createSignetProof, keyThumbprint } from './proof';

/** An authorizing server API origin: HTTPS, or HTTP on `localhost`, `127.0.0.1`, or `[::1]`, with no path or credentials. */
export const authorizingServerOrigin = (value: string) => {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw Error('Authorizing server requires an HTTPS origin or loopback HTTP');
  return url.origin;
};

/** What a presenting client keeps on disk (0600) for one enrolled Signet. */
export const signetCredentialSchema = z
  .object({
    url: z.string().transform(authorizingServerOrigin),
    signetId: z.uuid(),
    owner: ownerRefSchema.optional(),
    enrollmentId: z.uuid(),
    lifecycle: signetLifecycleSchema,
    taskId: z.uuid().nullable(),
    keyFile: z.string().refine(isAbsolute),
    renewalCredential: z.string().regex(renewalCredentialPattern),
    accessToken: z.string().regex(accessTokenPattern),
    expiresAt: z.iso.datetime(),
    renewalExpiresAt: z.iso.datetime(),
    idleExpiresAt: z.iso.datetime(),
    tokenType: z.literal('DPoP'),
  })
  .strict();
export type SignetCredential = z.infer<typeof signetCredentialSchema>;
/** A collected or enrolled Signet, as `saveCollectedSignet` writes it next to its key. */
export const deliveredSignetSchema = signetCredentialSchema.omit({ url: true, keyFile: true });
export type DeliveredSignet = z.infer<typeof deliveredSignetSchema>;
const enrolledCredentialsSchema = signetCredentialsSchema.required({ renewalCredential: true });
/** What `enrollSignet` returns: the enrollment's credentials and the Signet they present. */
export type EnrolledSignet = z.infer<typeof enrolledCredentialsSchema> & { signetId: string };
const renewalResponseSchema = deliveredSignetSchema.omit({
  signetId: true,
  owner: true,
  renewalCredential: true,
});
const refreshing = new Map<string, Promise<SignetCredential>>();

export const generateSignetKey = () =>
  signetKeySchema.parse(
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' }),
  );
export const signetPublicKey = (key: unknown) =>
  publicClientKeySchema.parse(
    createPublicKey(createPrivateKey({ key: signetKeySchema.parse(key), format: 'jwk' })).export({
      format: 'jwk',
    }),
  );

export class SignetHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail?: string,
    readonly refusal?: string,
    readonly refusalMessage?: string,
  ) {
    super(`Signet request refused (${status})${detail ? `: ${detail}` : ''}`);
  }
}
export interface SignetRequestOptions {
  signal?: AbortSignal;
  /** Defaults to 20 s; raise it for large uploads. */
  timeoutMs?: number;
}
const requestSignal = ({ signal, timeoutMs = 20000 }: SignetRequestOptions = {}) =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

/** Stop this caller waiting without canceling shared credential renewal. */
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void pending.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

type ErrorInfo = { detail?: string; refusal?: string; refusalMessage?: string };

/** The server's JSON reason and optional structured refusal (`details[0].code`), else raw body text. */
const errorInfo = async (response: Response): Promise<ErrorInfo> => {
  const text = (await response.text().catch(() => '')).slice(0, 65_536).trim();
  try {
    const body = JSON.parse(text) as { message?: unknown; error?: unknown; details?: unknown };
    const error = body.error as { message?: unknown } | string | undefined;
    const errorMessage = typeof error === 'string' ? error : error?.message;
    const message = typeof body.message === 'string' ? body.message : errorMessage;
    const detail = typeof message === 'string' ? message.slice(0, 500) : undefined;
    const firstDetail = Array.isArray(body.details) ? body.details[0] : undefined;
    const refusal =
      firstDetail && typeof firstDetail === 'object' && typeof firstDetail.code === 'string'
        ? firstDetail.code.slice(0, 128)
        : undefined;
    const refusalMessage =
      firstDetail && typeof firstDetail === 'object' && typeof firstDetail.message === 'string'
        ? firstDetail.message.slice(0, 500)
        : undefined;
    if (detail || refusal) return { detail, refusal, refusalMessage };
  } catch {}
  return { detail: text.replace(/\s+/g, ' ').slice(0, 500) || undefined };
};

/** POST to the authorizing server's access API and return the response's `data`. */
export async function signetPost(
  url: string,
  action: string,
  body: unknown,
  headers: Record<string, string> = {},
  onDispatch?: () => void,
  options: SignetRequestOptions = {},
): Promise<unknown> {
  if (!/^[a-zA-Z]+$/.test(action)) throw Error('Invalid Signet action');
  const signal = requestSignal(options);
  signal.throwIfAborted();
  const serialized = JSON.stringify(body);
  onDispatch?.();
  signal.throwIfAborted();
  const pendingResponse = fetch(`${authorizingServerOrigin(url)}/api/v1/access/${action}`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'content-type': 'application/json', ...headers },
    body: serialized,
  });
  // Also close a response from a transport that settles after cancellation.
  void pendingResponse.then(
    (response) => {
      if (signal.aborted) void response.body?.cancel().catch(() => {});
    },
    () => {},
  );
  const response = await abortable(pendingResponse, signal);
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  if (!response.ok) {
    const info = await errorInfo(response);
    throw new SignetHttpError(response.status, info.detail, info.refusal, info.refusalMessage);
  }
  const reader = response.body?.getReader();
  if (!reader) throw Error('Signet response unavailable');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 1_048_576) throw Error('Signet response exceeds limit');
      chunks.push(next.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  signal.throwIfAborted();
  return z.object({ data: z.unknown() }).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    .data;
}

/** A DPoP proof for an arbitrary server HTTP request (`method` + `path`, e.g. `/api/v1/systemFile`), bound to a fresh nonce. */
export async function signetProofFor(
  url: string,
  method: string,
  path: string,
  keyFile: string,
  token?: string,
  options: SignetRequestOptions = {},
): Promise<string> {
  if (!path.startsWith('/') || path.startsWith('//')) throw Error('Invalid Signet request path');
  const signal = requestSignal(options);
  signal.throwIfAborted();
  const key = signetKeySchema.parse(await abortable(readPrivateJson(keyFile), signal));
  signal.throwIfAborted();
  const { nonce } = z
    .object({ nonce: nonceSchema })
    .parse(await signetPost(url, 'nonce', {}, {}, undefined, { signal }));
  signal.throwIfAborted();
  return createSignetProof({
    privateKey: key,
    publicKey: signetPublicKey(key),
    nonce,
    url: `${authorizingServerOrigin(url)}${path}`,
    method: method.toUpperCase(),
    token,
  });
}

/** A DPoP proof for one call to `action`, bound to a fresh server nonce (and the token, if any). */
export const signetProof = (
  url: string,
  action: string,
  keyFile: string,
  token?: string,
  options: SignetRequestOptions = {},
): Promise<string> => {
  if (!/^[a-zA-Z]+$/.test(action)) throw Error('Invalid Signet action');
  return signetProofFor(url, 'POST', `/api/v1/access/${action}`, keyFile, token, options);
};

/**
 * A call signed by the caller's key with no access token: an Installation acting as itself, or a
 * person acting through `headers` (their API token).
 */
async function keyPost<T>(
  url: string,
  keyFile: string,
  action: string,
  body: unknown,
  schema: z.ZodType<T, unknown>,
  options: SignetRequestOptions = {},
  headers: Record<string, string> = {},
): Promise<T> {
  return schema.parse(
    await signetPost(
      url,
      action,
      body,
      { ...headers, DPoP: await signetProof(url, action, keyFile, undefined, options) },
      undefined,
      options,
    ),
  );
}

export async function bootstrapInfrastructureResource(
  url: string,
  keyFile: string,
  bootstrapToken: string,
  options: SignetRequestOptions = {},
) {
  if (bootstrapToken.trim().length < 16 || bootstrapToken.length > 256)
    throw Error('Infrastructure bootstrap token is required');
  const { installationId, infrastructureResourceId, ...signet } = await keyPost(
    url,
    keyFile,
    'bootstrapInfrastructureResource',
    { bootstrapToken },
    deliveredSignetSchema.extend({
      installationId: z.uuid(),
      infrastructureResourceId: z.uuid(),
      lifecycle: z.literal('ongoing'),
    }),
    options,
  );
  return { installationId, infrastructureResourceId, signet };
}

/** Make this installation known to the authorizing server. Idempotent for the same key. */
export const registerInstallation = (
  url: string,
  keyFile: string,
  installation: { kind: InstallationKind; name: string; sourceId?: string },
  options: SignetRequestOptions = {},
) =>
  readPrivateJson(keyFile).then((key) =>
    keyPost(
      url,
      keyFile,
      'registerInstallation',
      { ...installation, publicKey: signetPublicKey(key) },
      registerInstallationResponseSchema,
      options,
    ),
  );

/** Ask to be registered as an integration; a person claims the review code on the authorizing server. */
export const requestRegistration = (
  url: string,
  keyFile: string,
  terms: RegistrationRequest,
  options: SignetRequestOptions = {},
) =>
  keyPost(
    url,
    keyFile,
    'requestRegistration',
    { terms },
    requestRegistrationResponseSchema,
    options,
  );

/**
 * This installation's pending request, its inquiries, and the join requests aimed at its
 * integrations. Read per entry: an entry this package can't read is dropped and listed in `dropped`.
 */
export const installationInquiries = (
  url: string,
  keyFile: string,
  options: SignetRequestOptions = {},
) =>
  keyPost(
    url,
    keyFile,
    'installationInquiries',
    {},
    z.unknown().transform((value) => parseInstallationInquiries(value)),
    options,
  );

/**
 * Ask whoever can manage one of this installation's Signets to change what it carries. One open ask
 * per Signet: a second while one awaits review is refused (409); cancel the open one to ask again.
 */
export const requestEntitlementChange = (
  url: string,
  keyFile: string,
  request: EntitlementChangeRequest,
  options: SignetRequestOptions = {},
) =>
  keyPost(
    url,
    keyFile,
    'requestEntitlementChange',
    request,
    entitlementChangeResponseSchema,
    options,
  );

export const cancelInstallationInquiry = (
  url: string,
  keyFile: string,
  inquiryId: string,
  options: SignetRequestOptions = {},
) =>
  keyPost(
    url,
    keyFile,
    'cancelInstallationInquiry',
    { inquiryId },
    z.object({ id: z.uuid() }),
    options,
  );

/**
 * Collect the Signet an approved inquiry minted. Returns null while it awaits review (the server
 * answers 409) and throws once it is declined, denied or past its delivery deadline (403).
 */
export async function collectSignet(
  url: string,
  keyFile: string,
  inquiryId: string,
  options: SignetRequestOptions = {},
) {
  try {
    return await keyPost(
      url,
      keyFile,
      'collectSignet',
      { inquiryId },
      collectedSignetSchema,
      options,
    );
  } catch (error) {
    if (error instanceof SignetHttpError && error.status === 409) return null;
    throw error;
  }
}

/** Poll `collectSignet` until the request is approved; throws once it is declined or expires. */
export async function awaitSignet(
  url: string,
  keyFile: string,
  inquiryId: string,
  { intervalMs = 5000, signal }: { intervalMs?: number; signal?: AbortSignal } = {},
) {
  for (;;) {
    signal?.throwIfAborted();
    const collected = await collectSignet(url, keyFile, inquiryId, { signal });
    if (collected) return collected;
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener('abort', aborted);
        resolve();
      };
      const timer = setTimeout(done, intervalMs);
      const aborted = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }
}

/**
 * Ask for a Signet, to be presented with this key. The authorizing server records a `signetRequest` Inquiry
 * (approved at once when the caller manages every integration it asks on); pass the
 * returned `requestId` to `collectSignet` or `awaitSignet`.
 */
export const requestSignet = async (
  url: string,
  keyFile: string,
  apiToken: string,
  request: z.input<typeof signetProposalSchema>,
  options: SignetRequestOptions = {},
): Promise<SignetRequestResponse> =>
  keyPost(
    url,
    keyFile,
    'requestSignet',
    {
      ...signetProposalSchema.parse(request),
      publicKey: signetPublicKey(await readPrivateJson(keyFile)),
    },
    signetRequestResponseSchema,
    options,
    { authorization: `Bearer ${apiToken}` },
  );

/**
 * Enroll this key on a Signet issued to the caller (an owner's `owner/grant`), or re-enroll after
 * the enrollment or its idle window expired. `expectedRevision` is the Signet's current revision.
 */
export const enrollSignet = async (
  url: string,
  keyFile: string,
  apiToken: string,
  enrollment: { signetId: string; expectedRevision: number; name: string },
  options: SignetRequestOptions = {},
): Promise<EnrolledSignet> => ({
  ...(await keyPost(
    url,
    keyFile,
    'enrollSignet',
    { ...enrollment, publicKey: signetPublicKey(await readPrivateJson(keyFile)) },
    enrolledCredentialsSchema,
    options,
    { authorization: `Bearer ${apiToken}` },
  )),
  signetId: enrollment.signetId,
});

/**
 * The Signets held by this installation's integrations, and those that reach a resource on one of
 * them (`hostedSignets`).
 * Read per entry: a Signet whose grants this package can't read is dropped and listed in `dropped`.
 */
export const installationSignets = (
  url: string,
  keyFile: string,
  options: SignetRequestOptions = {},
) =>
  keyPost(
    url,
    keyFile,
    'installationSignets',
    {},
    z.unknown().transform((value) => parseInstallationSignets(value)),
    options,
  );

/** Enroll this installation's key on a Signet one of its integrations holds. */
export const enrollInstallationSignet = (
  url: string,
  keyFile: string,
  signetId: string,
  options: SignetRequestOptions = {},
) =>
  keyPost(url, keyFile, 'enrollInstallationSignet', { signetId }, collectedSignetSchema, options);

/** Move this installation to a new key; both keys sign, the new proof bound to the current key. */
export async function rotateInstallationKey(
  url: string,
  keyFile: string,
  newKeyFile: string,
  options: SignetRequestOptions = {},
) {
  const publicKey = signetPublicKey(await readPrivateJson(newKeyFile));
  const currentThumbprint = await keyThumbprint(signetPublicKey(await readPrivateJson(keyFile)));
  const proof = await signetProof(
    url,
    'rotateInstallationKey',
    newKeyFile,
    currentThumbprint,
    options,
  );
  return keyPost(
    url,
    keyFile,
    'rotateInstallationKey',
    { publicKey, proof },
    registerInstallationResponseSchema,
    options,
  );
}

/** Write a collected Signet next to its key; the file is what a SignetClient presents. */
export async function saveCollectedSignet(
  credentialFile: string,
  url: string,
  keyFile: string,
  collected: DeliveredSignet,
) {
  const credential = signetCredentialSchema.parse({ ...collected, url, keyFile });
  await writePrivateJson(credentialFile, credential);
  return credential;
}

export type SignetAction =
  | 'describe'
  | 'execute'
  | 'closeTask'
  | 'verifyAuthority'
  | 'completeTask'
  | 'resolveRun'
  | 'delegateRun'
  | 'renewRun'
  | 'revokeRun'
  | 'releaseSubscription'
  | 'reportSubscriptionLimits'
  | 'reportCredentialRejected';
const signetActions: SignetAction[] = [
  'describe',
  'execute',
  'closeTask',
  'verifyAuthority',
  'completeTask',
  'resolveRun',
  'delegateRun',
  'renewRun',
  'revokeRun',
  'releaseSubscription',
  'reportSubscriptionLimits',
  'reportCredentialRejected',
];

/** Presents one enrolled Signet: renews its access token and signs each call with the device key. */
export class SignetClient {
  constructor(
    readonly url: string,
    private credentialFile: string,
    readonly signetId: string,
  ) {
    this.url = authorizingServerOrigin(url);
  }
  /** A client for the Signet a credential file holds. */
  static async fromFile(credentialFile: string) {
    const credential = signetCredentialSchema.parse(await readPrivateJson(credentialFile));
    return new SignetClient(credential.url, credentialFile, credential.signetId);
  }
  private async credentials(force = false, signal = requestSignal(), allowRenewal = true) {
    signal.throwIfAborted();
    const credential = signetCredentialSchema.parse(
      await abortable(readPrivateJson(this.credentialFile), signal),
    );
    signal.throwIfAborted();
    if (credential.url !== this.url || credential.signetId !== this.signetId)
      throw Error('Signet credential audience mismatch');
    if (Date.parse(credential.idleExpiresAt) <= Date.now())
      throw Error('Signet enrollment idle timeout; enroll this device again');
    if (!allowRenewal) {
      if (Date.parse(credential.expiresAt) <= Date.now())
        throw Error('Task completion requires an unexpired existing access token');
      return credential;
    }
    if (!force && Date.parse(credential.expiresAt) > Date.now() + 30000) return credential;
    if (Date.parse(credential.renewalExpiresAt) <= Date.now())
      throw Error('Signet enrollment expired; request renewed approval');
    const existing = refreshing.get(this.credentialFile);
    if (existing) return abortable(existing, signal);
    const refresh = (async () => {
      // Renewal belongs to the credential file, not the first waiting caller.
      const refreshSignal = requestSignal();
      const response = renewalResponseSchema.parse(
        await signetPost(
          this.url,
          'renewSignet',
          { renewalCredential: credential.renewalCredential },
          {
            DPoP: await signetProof(this.url, 'renewSignet', credential.keyFile, undefined, {
              signal: refreshSignal,
            }),
          },
          undefined,
          { signal: refreshSignal },
        ),
      );
      if (
        response.enrollmentId !== credential.enrollmentId ||
        response.lifecycle !== credential.lifecycle ||
        response.taskId !== credential.taskId
      )
        throw Error('Signet enrollment changed');
      const updated = signetCredentialSchema.parse({ ...credential, ...response });
      await writePrivateJson(this.credentialFile, updated);
      return updated;
    })();
    refreshing.set(this.credentialFile, refresh);
    const settled = refresh.finally(() => refreshing.delete(this.credentialFile));
    return abortable(settled, signal);
  }
  async renew(options: SignetRequestOptions = {}): Promise<void> {
    const signal = requestSignal(options);
    await this.credentials(true, signal);
    signal.throwIfAborted();
  }
  /** Renews the Signet access token if needed and returns `Authorization: DPoP …` + `DPoP` headers for any server endpoint. */
  async authHeaders(
    method: string,
    path: string,
    options: SignetRequestOptions = {},
  ): Promise<{ authorization: string; DPoP: string }> {
    const signal = requestSignal(options);
    signal.throwIfAborted();
    const credential = await this.credentials(false, signal);
    signal.throwIfAborted();
    const proof = await signetProofFor(
      this.url,
      method,
      path,
      credential.keyFile,
      credential.accessToken,
      { signal, timeoutMs: options.timeoutMs },
    );
    signal.throwIfAborted();
    return { authorization: `DPoP ${credential.accessToken}`, DPoP: proof };
  }
  async post(
    action: SignetAction,
    body: unknown,
    onDispatch?: () => void,
    options: SignetRequestOptions = {},
  ) {
    if (!signetActions.includes(action)) throw Error('Unsupported Signet action');
    const signal = requestSignal(options);
    signal.throwIfAborted();
    const credential = await this.credentials(false, signal, action !== 'completeTask');
    signal.throwIfAborted();
    const proof = await signetProof(this.url, action, credential.keyFile, credential.accessToken, {
      signal,
      timeoutMs: options.timeoutMs,
    });
    signal.throwIfAborted();
    return signetPost(
      this.url,
      action,
      body,
      { authorization: `DPoP ${credential.accessToken}`, DPoP: proof },
      onDispatch,
      { signal, timeoutMs: options.timeoutMs },
    );
  }
  /** Read per entry: a resource whose lens this package can't read is dropped, listed in `dropped`. */
  async describe(options: SignetRequestOptions = {}) {
    return parseSignetDescription(
      await this.post('describe', { signetId: this.signetId }, undefined, options),
    );
  }
  /**
   * The access token and a proof bound to the Signet socket, for `authenticateSignet` (or, with
   * `renew`, a freshly renewed token for `renewPresentation`). Each proof spends one server nonce.
   */
  async socketPresentation(options: SignetRequestOptions & { renew?: boolean } = {}) {
    const signal = requestSignal(options);
    const credential = await this.credentials(options.renew ?? false, signal);
    signal.throwIfAborted();
    const proof = await signetProof(
      this.url,
      signetSocketAction,
      credential.keyFile,
      credential.accessToken,
      { signal, timeoutMs: options.timeoutMs },
    );
    return { accessToken: credential.accessToken, proof, expiresAt: credential.expiresAt };
  }
  /** Run one integration operation through the Signet; every call is a new request id. */
  async execute(
    request: Omit<AccessRequestInput, 'requestId' | 'signetId'>,
    options: SignetRequestOptions = {},
  ) {
    return accessResultSchema.parse(
      await this.post(
        'execute',
        { ...request, signetId: this.signetId, requestId: Bun.randomUUIDv7() },
        undefined,
        options,
      ),
    );
  }
}
