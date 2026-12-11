import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bootstrapInfrastructureResource,
  collectSignet,
  generateSignetKey,
  installationInquiries,
  keyThumbprint,
  registerInstallation,
  requestEntitlementChange,
  requestRegistration,
  SignetClient,
  SignetHttpError,
  saveCollectedSignet,
  signetPost,
  signetPublicKey,
  verifySignetProof,
  writePrivateJson,
} from '../src';

const uuid = () => Bun.randomUUIDv7();
const token = (prefix: string) => `${prefix}${'a'.repeat(43)}`;
const nonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

type Call = { action: string; body: Record<string, unknown>; headers: Headers };
const calls: Call[] = [];
const nonces = new Set<string>();
let approved = false;
let denied = false;
let server: ReturnType<typeof Bun.serve>;
let url: string;
const signetId = uuid();
const enrollmentId = uuid();
const installationId = uuid();
const inquiryId = uuid();
const credentials = (minutes: number) => ({
  enrollmentId,
  lifecycle: 'ongoing',
  taskId: null,
  accessToken: token('kingdom_'),
  expiresAt: new Date(Date.now() + minutes * 60000).toISOString(),
  renewalExpiresAt: new Date(Date.now() + 86400000).toISOString(),
  idleExpiresAt: new Date(Date.now() + 86400000).toISOString(),
  tokenType: 'DPoP',
});

const verify = async (request: Request, action: string, accessToken?: string) => {
  const proof = await verifySignetProof({
    proof: request.headers.get('dpop') ?? '',
    url: `${url}/api/v1/access/${action}`,
    method: 'POST',
    now: new Date(),
    token: accessToken,
  });
  if (!nonces.delete(proof.nonce)) throw Error('nonce');
  return proof;
};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const action = new URL(request.url).pathname.split('/').pop()!;
      const body = (await request.json()) as Record<string, unknown>;
      calls.push({ action, body, headers: request.headers });
      const ok = (data: unknown) => Response.json({ data });
      if (action === 'nonce') {
        const value = nonce();
        nonces.add(value);
        return ok({ nonce: value, expiresAt: new Date().toISOString() });
      }
      try {
        if (action === 'bootstrapInfrastructureResource') {
          await verify(request, action);
          if (body.bootstrapToken !== 'single-use-bootstrap-token')
            return new Response(null, { status: 403 });
          return ok({
            ...credentials(5),
            signetId,
            installationId,
            infrastructureResourceId: uuid(),
            renewalCredential: token('signet_renew_'),
          });
        }
        if (action === 'registerInstallation') {
          await verify(request, action);
          return ok({ installationId });
        }
        if (action === 'requestRegistration') {
          await verify(request, action);
          return ok({
            reviewCode: 'ABC123ABC123',
            expiresAt: new Date(Date.now() + 600000).toISOString(),
            reviewUrl: 'https://kingdom.example/dashboard?reviewSignet=ABC123ABC123',
          });
        }
        if (action === 'requestEntitlementChange') {
          await verify(request, action);
          return ok({
            inquiryId,
            status: 'sent',
            expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
            reviewUrl: 'https://kingdom.example/communications/inquiries/received',
          });
        }
        if (action === 'installationInquiries') {
          await verify(request, action);
          return ok({ pending: null, declinedAt: null, inquiries: [], hostedSignetRequests: [] });
        }
        if (action === 'collectSignet') {
          await verify(request, action);
          if (denied)
            return Response.json(
              {
                error: 'PERMISSION_DENIED',
                message: 'Approval not available',
                guidance: 'requestPermission',
                requestId: 'request-1',
              },
              { status: 403 },
            );
          if (!approved)
            return Response.json({ message: 'Approval not available' }, { status: 409 });
          return ok({
            ...credentials(-1),
            renewalCredential: token('signet_renew_'),
            signetId,
            owner: { ownerModel: 'User', userId: uuid(), organizationId: null, spaceId: null },
          });
        }
        if (action === 'renewSignet') {
          await verify(request, action);
          return ok(credentials(5));
        }
        if (action === 'execute') {
          const accessToken = request.headers.get('authorization')?.slice(5);
          await verify(request, action, accessToken);
          return ok({ executionId: uuid(), result: { echoed: body.operation } });
        }
      } catch {
        return Response.json({ message: 'Invalid proof' }, { status: 401 });
      }
      return new Response('missing', { status: 404 });
    },
  });
  url = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

describe('proofs', () => {
  test('a proof verifies against its own key and binds the access token', async () => {
    const key = generateSignetKey();
    const { createSignetProof } = await import('../src/proof');
    const proof = await createSignetProof({
      privateKey: key,
      publicKey: signetPublicKey(key),
      nonce: nonce(),
      url: 'https://kingdom.test/api/v1/access/execute',
      method: 'POST',
      token: 'kingdom_x',
    });
    const verified = await verifySignetProof({
      proof,
      url: 'https://kingdom.test/api/v1/access/execute',
      method: 'POST',
      now: new Date(),
      token: 'kingdom_x',
      keyThumbprint: await keyThumbprint(signetPublicKey(key)),
    });
    expect(verified.publicKey).toEqual(signetPublicKey(key));
    await expect(
      verifySignetProof({
        proof,
        url: 'https://kingdom.test/api/v1/access/execute',
        method: 'POST',
        now: new Date(),
        token: 'kingdom_y',
      }),
    ).rejects.toThrow();
  });
});

describe('pairing and presentation', () => {
  test('bootstraps an infrastructure resource with a proof from its own key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'signet-resource-'));
    const keyFile = join(dir, 'installation-key.json');
    await writePrivateJson(keyFile, generateSignetKey());
    const result = await bootstrapInfrastructureResource(
      url,
      keyFile,
      'single-use-bootstrap-token',
    );
    expect(result.installationId).toBe(installationId);
    expect(result.signet.signetId).toBe(signetId);
    const file = join(dir, 'signet.json');
    await saveCollectedSignet(file, url, keyFile, result.signet);
    expect((await SignetClient.fromFile(file)).signetId).toBe(signetId);
    await expect(
      bootstrapInfrastructureResource(url, keyFile, 'spent-bootstrap-token'),
    ).rejects.toThrow();
  });

  test('registers, asks, waits for approval, then renews and executes with DPoP', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'signet-'));
    const keyFile = join(directory, 'key.json');
    await writePrivateJson(keyFile, generateSignetKey());
    expect(
      await registerInstallation(url, keyFile, {
        kind: 'archive',
        name: 'Laptop Archive',
        sourceId: Bun.randomUUIDv7(),
      }),
    ).toEqual({ installationId });
    expect(calls.at(-1)?.body).toMatchObject({ kind: 'archive', publicKey: { kty: 'EC' } });
    const pending = await requestRegistration(url, keyFile, {
      name: 'Laptop Archive',
      lifecycle: 'ongoing',
      resources: [],
      expiresAt: null,
      maxRequests: null,
    });
    expect(pending.reviewCode).toBe('ABC123ABC123');
    expect(pending.reviewUrl).toBe('https://kingdom.example/dashboard?reviewSignet=ABC123ABC123');
    expect(await installationInquiries(url, keyFile)).toEqual({
      pending: null,
      declinedAt: null,
      inquiries: [],
      hostedSignetRequests: [],
      dropped: [],
    });
    const asked = await requestEntitlementChange(url, keyFile, {
      signetId,
      add: [{ resourceKind: 'subscription', operations: { picks: ['subscription.use'] } }],
    });
    expect(asked).toMatchObject({ inquiryId, status: 'sent' });
    expect(calls.at(-1)).toMatchObject({
      action: 'requestEntitlementChange',
      body: { signetId },
    });
    expect(await collectSignet(url, keyFile, inquiryId)).toBeNull();
    approved = true;
    const collected = await collectSignet(url, keyFile, inquiryId);
    expect(collected?.signetId).toBe(signetId);
    expect(collected).not.toHaveProperty('integrationId');
    const credentialFile = join(directory, 'signet.json');
    await saveCollectedSignet(credentialFile, url, keyFile, collected!);

    const client = await SignetClient.fromFile(credentialFile);
    const result = await client.execute({
      integrationId: uuid(),
      operation: 'sessions.write',
      input: { resourceId: uuid(), limit: 20 },
    });
    expect(result.result).toEqual({ echoed: 'sessions.write' });
    expect(calls.filter((call) => call.action === 'renewSignet')).toHaveLength(1);
    const execute = calls.findLast((call) => call.action === 'execute')!;
    expect(execute.headers.get('authorization')).toStartWith('DPoP kingdom_');
    expect(execute.body.signetId).toBe(signetId);
  });

  test('a credential file holding a Signet-level integrationId is not a valid credential', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'signet-'));
    const keyFile = join(directory, 'key.json');
    await writePrivateJson(keyFile, generateSignetKey());
    approved = true;
    const collected = await collectSignet(url, keyFile, inquiryId);
    const credentialFile = join(directory, 'signet.json');
    const saved = await saveCollectedSignet(credentialFile, url, keyFile, collected!);
    await writePrivateJson(credentialFile, { ...saved, integrationId: uuid() });

    await expect(SignetClient.fromFile(credentialFile)).rejects.toThrow();
  });

  test('a denied registration throws with the status and Kingdom message', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'signet-'));
    const keyFile = join(directory, 'key.json');
    await writePrivateJson(keyFile, generateSignetKey());
    denied = true;
    const error = await collectSignet(url, keyFile, inquiryId).catch((caught: unknown) => caught);
    denied = false;
    expect(error).toBeInstanceOf(SignetHttpError);
    expect((error as SignetHttpError).status).toBe(403);
    expect((error as SignetHttpError).detail).toBe('Approval not available');
  });

  test('a refusal from a proxy in front of Kingdom keeps its page', async () => {
    const proxy = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('<html>\n  <title>Blocked</title>\n</html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
    });
    try {
      const error = await signetPost(proxy.url.href, 'nonce', {}).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(SignetHttpError);
      expect((error as SignetHttpError).detail).toBe('<html> <title>Blocked</title> </html>');
    } finally {
      proxy.stop(true);
    }
  });
});
