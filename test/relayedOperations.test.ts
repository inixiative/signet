import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { z } from 'zod';
import {
  generateSignetKey,
  InstallationSocket,
  type InstallationSocketExtension,
  makeRelayedOperations,
  operationResponseEnvelopeSchema,
  type RelayedOperationCatalog,
  relayedOperationCommonRefusals,
  relayedOperationRefusal,
  relayedOperationResult,
  writePrivateJson,
} from '../src';

const uuid = () => Bun.randomUUIDv7();
const frames: Record<string, unknown>[] = [];
let kingdom: ServerWebSocket<unknown> | null = null;
let server: ReturnType<typeof Bun.serve>;
let url: string;
let keyFile: string;
let socket: InstallationSocket | null = null;
/** What happens while the server checks the host's proof, before it signs the host in. */
let whileSigningIn = async () => {};

const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
  for (const start = Date.now(); !predicate(); await Bun.sleep(5))
    if (Date.now() - start > timeoutMs) throw Error('waitFor timed out');
};

const catalog = {
  'demo.echo': {
    input: z.strictObject({ text: z.string().min(1) }),
    context: z.strictObject({ scope: z.string().min(1) }),
    result: z.strictObject({ echoed: z.string() }),
    refusals: z.enum([...relayedOperationCommonRefusals, 'rejected']),
    deniedRefusals: ['rejected'] as const,
    timeoutMs: 5_000,
  },
  'demo.unhandled': {
    input: z.strictObject({}),
    context: z.strictObject({}),
    result: z.strictObject({ ok: z.boolean() }),
    refusals: z.enum([...relayedOperationCommonRefusals]),
    deniedRefusals: [] as const,
    timeoutMs: 5_000,
  },
} satisfies RelayedOperationCatalog;

beforeAll(async () => {
  keyFile = join(await mkdtemp(join(tmpdir(), 'signet-relayed-')), 'key.json');
  await writePrivateJson(keyFile, generateSignetKey());
  server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (req.headers.get('upgrade') === 'websocket')
        return srv.upgrade(req, { data: null }) ? undefined : new Response(null, { status: 426 });
      const action = new URL(req.url).pathname.split('/').at(-1);
      if (action === 'nonce') {
        const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
        return Response.json({ data: { nonce } });
      }
      return Response.json({
        data: { pending: null, declinedAt: null, inquiries: [], hostedSignetRequests: [] },
      });
    },
    websocket: {
      open(ws) {
        kingdom = ws;
        ws.send(JSON.stringify({ type: 'connected', connectionId: uuid() }));
      },
      async message(ws, raw) {
        const frame = JSON.parse(String(raw)) as Record<string, unknown>;
        if (frame.action === 'authenticateInstallation') {
          await whileSigningIn();
          ws.send(JSON.stringify({ type: 'installation', installationId: uuid() }));
          return;
        }
        if (frame.action !== 'ping') frames.push(frame);
      },
      close(ws) {
        if (kingdom === ws) kingdom = null;
      },
    },
  });
  url = `http://localhost:${server.port}`;
});

afterEach(async () => {
  socket?.close();
  socket = null;
  await waitFor(() => kingdom === null);
  frames.length = 0;
  whileSigningIn = async () => {};
});

afterAll(() => server.stop(true));

test('InstallationSocket serves bound relayed operations and extensions', async () => {
  const errors: unknown[] = [];
  const customFrames: Record<string, unknown>[] = [];
  let authenticatedCount = 0;
  let disconnectedCount = 0;

  const extension: InstallationSocketExtension = {
    onAuthenticated: (ctx) => {
      authenticatedCount++;
      ctx.send({ action: 'extension.ready' });
    },
    onFrame: (frame, ctx) => {
      if (frame.type !== 'extension.ping') return false;
      customFrames.push(frame);
      ctx.send({ action: 'extension.pong', token: frame.token });
      return true;
    },
    onDisconnected: () => {
      disconnectedCount++;
    },
  };

  socket = new InstallationSocket({
    url,
    keyFile,
    onSnapshot: () => {},
    onError: (error) => void errors.push(error),
    operations: makeRelayedOperations(catalog, {
      'demo.echo': (frame) => {
        if (frame.input.text === 'throw') throw Error('boom');
        if (frame.input.text === 'refuse') return relayedOperationRefusal('rejected', 'nope');
        return relayedOperationResult({ echoed: `${frame.scope}:${frame.input.text}` });
      },
    }),
    extensions: [extension],
  });

  socket.start();
  await waitFor(
    () => socket?.connected === true && frames.some((f) => f.action === 'extension.ready'),
  );
  expect(authenticatedCount).toBe(1);

  const signetId = uuid();
  const req1 = uuid();
  kingdom?.send(
    JSON.stringify({
      type: 'operation.request',
      requestId: req1,
      signetId,
      acceptedRevision: 1,
      scope: 's1',
      operation: 'demo.echo',
      input: { text: 'hello' },
    }),
  );

  const req2 = uuid();
  kingdom?.send(
    JSON.stringify({
      type: 'operation.request',
      requestId: req2,
      signetId,
      acceptedRevision: 1,
      scope: 's1',
      operation: 'demo.echo',
      input: { text: 'refuse' },
    }),
  );

  const req3 = uuid();
  kingdom?.send(
    JSON.stringify({
      type: 'operation.request',
      requestId: req3,
      signetId,
      acceptedRevision: 1,
      operation: 'demo.unhandled',
      input: {},
    }),
  );

  const req4 = uuid();
  kingdom?.send(
    JSON.stringify({
      type: 'operation.request',
      requestId: req4,
      signetId,
      acceptedRevision: 1,
      operation: 'demo.unknown',
      input: {},
    }),
  );

  const req5 = uuid();
  kingdom?.send(
    JSON.stringify({
      type: 'operation.request',
      requestId: req5,
      signetId,
      acceptedRevision: 1,
      scope: 's1',
      operation: 'demo.echo',
      input: { text: 'throw' },
    }),
  );

  kingdom?.send(JSON.stringify({ type: 'extension.ping', token: 'abc' }));

  await waitFor(
    () =>
      frames.filter((f) => f.action === 'operation.response').length === 5 &&
      frames.some((f) => f.action === 'extension.pong'),
  );

  const byId = new Map(
    frames
      .filter((f) => f.action === 'operation.response')
      .map((f) => {
        const parsed = operationResponseEnvelopeSchema.parse(f);
        return [parsed.requestId, parsed.outcome];
      }),
  );

  expect(byId.get(req1)).toEqual({ ok: true, result: { echoed: 's1:hello' } });
  expect(byId.get(req2)).toEqual({ ok: false, refusal: 'rejected', message: 'nope' });
  expect(byId.get(req3)).toEqual({
    ok: false,
    refusal: 'failed',
    message: 'This host serves no demo.unhandled',
  });
  expect(byId.get(req4)).toEqual({ ok: false, refusal: 'invalid_request' });
  expect(byId.get(req5)).toEqual({ ok: false, refusal: 'failed' });
  expect(customFrames).toEqual([{ type: 'extension.ping', token: 'abc' }]);
  expect(frames.find((f) => f.action === 'extension.pong')).toEqual({
    action: 'extension.pong',
    token: 'abc',
  });
  expect(errors.length).toBeGreaterThanOrEqual(2);

  socket.close();
  expect(disconnectedCount).toBe(1);
});

describe('a call that outlives its connection', () => {
  const askEcho = async (Socket = WebSocket) => {
    const asked = Promise.withResolvers<void>();
    const worked = Promise.withResolvers<void>();
    socket = new InstallationSocket({
      url,
      keyFile,
      onSnapshot: () => {},
      retryBaseMs: 50,
      WebSocket: Socket,
      operations: makeRelayedOperations(catalog, {
        'demo.echo': async (frame) => {
          asked.resolve();
          await worked.promise;
          return relayedOperationResult({ echoed: frame.input.text });
        },
      }),
    });
    socket.start();
    await waitFor(() => socket?.connected === true);
    const requestId = uuid();
    kingdom?.send(
      JSON.stringify({
        type: 'operation.request',
        requestId,
        signetId: uuid(),
        acceptedRevision: 1,
        scope: 's1',
        operation: 'demo.echo',
        input: { text: 'hello' },
      }),
    );
    await asked.promise;
    return { requestId, finishWork: worked.resolve };
  };
  const answerTo = (requestId: string) => ({
    action: 'operation.response',
    requestId,
    outcome: { ok: true, result: { echoed: 'hello' } },
  });
  const loseConnection = async () => {
    kingdom?.close(1001, 'Server shutting down');
    await waitFor(() => socket?.connected === false);
  };

  test('is answered on the next one, when it finishes after the reconnect', async () => {
    const { requestId, finishWork } = await askEcho();
    await loseConnection();
    await waitFor(() => socket?.connected === true);
    finishWork();
    await waitFor(() => frames.length === 1);
    expect(frames).toEqual([answerTo(requestId)]);
  });

  test('is answered on the next one, once, when it finishes in between', async () => {
    const { requestId, finishWork } = await askEcho();
    await loseConnection();
    finishWork();
    await waitFor(() => frames.length === 1);
    expect(socket?.connected).toBe(true);
    await loseConnection();
    await waitFor(() => socket?.connected === true);
    expect(frames).toEqual([answerTo(requestId)]);
  });

  test('is kept for the one after, when sending it fails', async () => {
    let failures = 0;
    const { requestId, finishWork } = await askEcho(
      class extends WebSocket {
        override send(data: string) {
          if (data.includes('operation.response') && failures++ === 0) throw Error('not sent');
          super.send(data);
        }
      } as typeof WebSocket,
    );
    await loseConnection();
    finishWork();
    await waitFor(() => failures === 1);
    expect(frames).toEqual([]);
    await loseConnection();
    await waitFor(() => frames.length === 1);
    expect(frames).toEqual([answerTo(requestId)]);
  });

  test('is not answered before the next one is signed in', async () => {
    const { requestId, finishWork } = await askEcho();
    let sentBeforeSignIn: number | undefined;
    whileSigningIn = async () => {
      finishWork();
      await Bun.sleep(50);
      sentBeforeSignIn = frames.length;
    };
    await loseConnection();
    await waitFor(() => socket?.connected === true);
    await waitFor(() => frames.length === 1);
    expect(sentBeforeSignIn).toBe(0);
    expect(frames).toEqual([answerTo(requestId)]);
  });

  test.each([
    'before',
    'after',
  ])('is not answered when it finishes %s the host closes', async (when) => {
    const { finishWork } = await askEcho();
    await loseConnection();
    if (when === 'before') finishWork();
    await Bun.sleep(0);
    socket?.close();
    finishWork();
    await Bun.sleep(0);
    socket?.start();
    await waitFor(() => socket?.connected === true);
    await Bun.sleep(50);
    expect(frames).toEqual([]);
  });
});

test('InstallationSocket throws when options.operations and an extension register the same operation', () => {
  const duplicate = makeRelayedOperations(catalog, {});
  expect(
    () =>
      new InstallationSocket({
        url,
        keyFile,
        sessionCount: () => 0,
        onSnapshot: () => {},
        operations: duplicate,
        extensions: [{ operations: duplicate }],
      }),
  ).toThrow('Duplicate relayed operation: demo.echo');
});
