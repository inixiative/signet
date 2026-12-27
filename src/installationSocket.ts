import { z } from 'zod';
import type { CheckIn } from './checkIn';
import {
  authorizingServerOrigin,
  installationInquiries,
  installationSignets,
  signetProof,
} from './client';
import {
  type InstallationSnapshot,
  installationSocketAction,
  parseInstallationSnapshot,
} from './contracts';
import type { DataStreamFamily, DataStreamHandlers, DataStreams } from './dataStreams';
import type { EventStreamHandlers, EventStreamKey } from './eventStreams';
import { HolderStreams } from './holderStreams';
import {
  type BoundRelayedOperations,
  type RelayedOperationCommonRefusal,
  type RelayedOperationResponder,
  relayedOperationRefusal,
} from './relayedOperations';
import { type ViewerHandlers, ViewerRelay } from './viewerRelay';

export type InstallationSocketExtensionContext = {
  send: (frame: Record<string, unknown>) => boolean;
  now: () => number;
  onError: (error: unknown) => void;
};

/**
 * Host-side protocol extension mounted onto an `InstallationSocket` (e.g. a provider's live
 * push-subscription protocol). Receives authenticated frames the socket doesn't handle itself,
 * can contribute relayed operations, and cleans up on disconnect.
 */
export type InstallationSocketExtension = {
  operations?: BoundRelayedOperations;
  onAuthenticated?: (context: InstallationSocketExtensionContext) => void;
  onFrame?: (
    frame: Record<string, unknown>,
    context: InstallationSocketExtensionContext,
  ) => boolean;
  onDisconnected?: () => void;
};

export type InstallationSocketOptions = {
  url: string;
  keyFile: string;
  onSnapshot: (snapshot: InstallationSnapshot) => void | Promise<void>;
  /** The authorizing server revoked this installation; the socket has stopped for good. */
  onRevoked?: () => void;
  /** The connection was lost; the socket reconnects and reopens what it held. */
  onDisconnected?: () => void;
  onError?: (error: unknown) => void;
  /** Reported on every ping so the server can show how busy this installation is. */
  sessionCount?: () => number;
  /** The latest check-in, repeated on every ping: its age tells a stuck service from a working one. */
  checkIn?: () => CheckIn | undefined;
  /** Relayed operations this installation serves, bound with `makeRelayedOperations`. */
  operations?: BoundRelayedOperations;
  /** Optional host-side protocol extensions. */
  extensions?: InstallationSocketExtension[];
  /** This installation's own web viewer, served to whoever the server lets open it. */
  viewer?: ViewerHandlers;
  /** Whether the viewer is served from the start; `serveViewer` changes it. Default: true. */
  viewerServing?: boolean;
  /** Hold event channels of the Signets this installation holds (their `eventChannels`). */
  eventStreams?: EventStreamHandlers;
  pingMs?: number;
  /** How long to wait for a `pong` (or any server frame) after a ping before reconnecting. */
  pongTimeoutMs?: number;
  /** Clock source for liveness checks (injectable for tests). */
  now?: () => number;
  pollMs?: number;
  retryBaseMs?: number;
  /** Stream opens sent per window, for each kind of stream (`DataStreamOptions`). */
  openBurst?: number;
  openWindowMs?: number;
  /** The most frames that may wait on the handlers, for each kind of stream (`DataStreamOptions`). */
  maxQueuedFrames?: number;
  retryMaxMs?: number;
  /** A server that never answers the proof (one without Installation sockets) is treated as down. */
  authTimeoutMs?: number;
  WebSocket?: typeof WebSocket;
};

const frameSchema = z.object({ type: z.string() }).loose();
/** WebSocket.OPEN, read from the spec rather than whichever WebSocket class was passed. */
const OPEN = 1;

/**
 * The authorizing server's live line to an Installation. It proves the installation's key, then receives a
 * snapshot of its inquiries and Signets on connect and again whenever one changes. While the
 * socket is down it polls the same reads, so nothing waits on the socket coming back. It also
 * serves bound relayed operations (`operations`), optional host extensions (`extensions`), viewer
 * frames (`viewer`), event channels (`eventStreams`), and attached data-stream families.
 */
export class InstallationSocket {
  private socket: WebSocket | null = null;
  private stopped = false;
  private attempts = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTickAt = 0;
  private authenticated = false;
  private polling = false;
  private pollGeneration = 0;
  /** Answers that were ready while no connection could carry them; the next one does. */
  private unsentAnswers: Record<string, unknown>[] = [];
  private readonly operations: BoundRelayedOperations;
  private readonly extensions: InstallationSocketExtension[];
  private readonly streams: HolderStreams;
  private readonly viewer: ViewerRelay | null;
  private readonly extensionContext: InstallationSocketExtensionContext;

  constructor(private readonly options: InstallationSocketOptions) {
    this.extensions = [...(options.extensions ?? [])];
    const operations: BoundRelayedOperations = {};
    for (const source of [
      options.operations,
      ...this.extensions.map((extension) => extension.operations),
    ]) {
      if (!source) continue;
      for (const [operation, bound] of Object.entries(source)) {
        if (Object.hasOwn(operations, operation))
          throw Error(`Duplicate relayed operation: ${operation}`);
        operations[operation] = bound;
      }
    }
    this.operations = operations;
    this.extensionContext = {
      send: (frame) => this.send(frame),
      now: () => this.now(),
      onError: (error) => this.options.onError?.(error),
    };
    this.streams = new HolderStreams((frame) => this.send(frame), options, {
      retryBaseMs: options.retryBaseMs,
      openBurst: options.openBurst,
      openWindowMs: options.openWindowMs,
      maxQueuedFrames: options.maxQueuedFrames,
      // Reconnecting authenticates afresh, and `up()` then reopens everything held.
      onPresentationExpired: () => {
        if (this.socket) this.dropDeadSocket(this.socket);
      },
    });
    this.viewer = options.viewer
      ? new ViewerRelay(
          options.viewer,
          {
            send: (frame) => this.send(frame),
            buffered: () => this.socket?.bufferedAmount ?? 0,
            onError: options.onError,
          },
          { serving: options.viewerServing ?? true },
        )
      : null;
  }

  get connected() {
    return this.authenticated;
  }

  start() {
    if (this.socket || this.retryTimer) return;
    this.stopped = false;
    this.connect();
  }

  /** Tell the server this installation is restarting (presence shows it as such), then close. */
  restarting() {
    this.send({ action: 'restarting' });
    this.close();
  }

  /** Start or stop answering the server's viewer frames (the owner's switch, changed on the machine). */
  serveViewer(serving: boolean) {
    this.viewer?.serve(serving);
  }

  /** Attach a provider-specific data-stream family to this socket. */
  attachDataStreams<Key extends object, Snapshot, Append>(
    family: DataStreamFamily<Key, Snapshot, Append>,
    handlers: DataStreamHandlers<Key, Snapshot, Append>,
  ): DataStreams<Key, Snapshot, Append> {
    return this.streams.attach(family, handlers);
  }

  close() {
    this.stopped = true;
    this.clearTimers();
    this.socket?.close(1000, 'closed');
    this.socket = null;
    this.authenticated = false;
    this.unsentAnswers = [];
    for (const extension of this.extensions) extension.onDisconnected?.();
    this.streams.down();
    this.viewer?.down();
  }

  /**
   * Listen on an event channel of a Signet this installation holds (needs `eventStreams`): events
   * from the moment the server opens it, none from before.
   */
  openEventChannel(channel: EventStreamKey) {
    this.streams.openEventChannel(channel);
  }

  leaveEventChannel(channel: EventStreamKey) {
    this.streams.leaveEventChannel(channel);
  }

  /** The event channels this socket holds open, or is opening. */
  heldEventChannels(): EventStreamKey[] {
    return this.streams.heldEventChannels();
  }

  private connect() {
    this.retryTimer = null;
    if (this.stopped) return;
    const Socket = this.options.WebSocket ?? WebSocket;
    const socket = new Socket(authorizingServerOrigin(this.options.url).replace(/^http/, 'ws'));
    this.socket = socket;
    this.authTimer = setTimeout(
      () => this.dropDeadSocket(socket),
      this.options.authTimeoutMs ?? 10_000,
    );
    socket.onmessage = (event) => void this.receive(socket, String(event.data));
    socket.onclose = () => this.disconnected(socket);
    socket.onerror = () => this.dropDeadSocket(socket);
  }

  private async receive(socket: WebSocket, raw: string) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    if (socket !== this.socket || typeof json !== 'object' || json === null) return;
    this.clearPongTimer();
    if (this.streams.receive(json as Record<string, unknown>)) return;
    const parsed = frameSchema.safeParse(json);
    if (!parsed.success) return;
    const frame = parsed.data;
    try {
      switch (frame.type) {
        case 'connected':
          if (this.authTimer) clearTimeout(this.authTimer);
          this.authTimer = setTimeout(
            () => this.dropDeadSocket(socket),
            this.options.authTimeoutMs ?? 10_000,
          );
          this.sendOn(socket, {
            action: 'authenticateInstallation',
            proof: await signetProof(
              this.options.url,
              installationSocketAction,
              this.options.keyFile,
            ),
          });
          return;
        case 'installation': {
          if (this.authTimer) clearTimeout(this.authTimer);
          this.authTimer = null;
          this.authenticated = true;
          this.attempts = 0;
          this.stopPolling();
          const pongMs = this.options.pongTimeoutMs ?? 5_000;
          const livenessMs = Math.min(2_000, Math.max(20, Math.floor(pongMs / 2)));
          this.lastTickAt = this.now();
          this.pingTimer ??= setInterval(
            () => this.sendPing(socket),
            this.options.pingMs ?? 20_000,
          );
          this.livenessTimer ??= setInterval(
            () => this.checkLiveness(socket, livenessMs),
            livenessMs,
          );
          for (const answer of this.unsentAnswers.splice(0)) this.answer(answer);
          for (const extension of this.extensions)
            extension.onAuthenticated?.(this.extensionContext);
          this.viewer?.announce();
          this.streams.up();
          return;
        }
        case 'pong':
          return;
        case 'installation.snapshot':
          await this.options.onSnapshot(parseInstallationSnapshot(frame));
          return;
        case 'installationRejected':
          this.dropDeadSocket(socket);
          return;
        case 'installationRevoked':
          this.close();
          this.options.onRevoked?.();
          return;
        case 'reconnect':
          this.dropDeadSocket(socket);
          return;
        case 'operation.request':
          // Only an authenticated Installation socket carries relayed calls.
          if (this.authenticated) await this.operationRequest(frame);
          return;
        case 'viewer.request':
        case 'viewer.request.body':
        case 'viewer.request.cancel':
        case 'viewer.socket.open':
        case 'viewer.socket.message':
        case 'viewer.socket.close':
          if (this.authenticated) this.viewer?.receive(frame);
          return;
        default:
          if (this.authenticated) {
            for (const extension of this.extensions)
              if (extension.onFrame?.(frame, this.extensionContext)) return;
          }
          return;
      }
    } catch (error) {
      this.options.onError?.(error);
      if (frame.type === 'connected') this.dropDeadSocket(socket);
    }
  }

  private async operationRequest(raw: Record<string, unknown>) {
    const requestId = z.uuid().safeParse(raw.requestId);
    if (!requestId.success) return this.options.onError?.(requestId.error);
    const operation = typeof raw.operation === 'string' ? raw.operation : null;
    const bound = operation ? this.operations[operation] : undefined;
    if (!operation || !bound) {
      this.options.onError?.(Error(`Unknown relayed operation: ${String(raw.operation)}`));
      return this.refuse(requestId.data, 'invalid_request');
    }
    const frame = bound.requestSchema.safeParse(raw);
    if (!frame.success) {
      this.options.onError?.(frame.error);
      return this.refuse(requestId.data, 'invalid_request');
    }
    if (!bound.handle)
      return this.refuse(requestId.data, 'failed', `This host serves no ${operation}`);
    let responded = false;
    const respond: RelayedOperationResponder = (outcome) => {
      responded = true;
      const response = bound.responseSchema.safeParse({
        action: 'operation.response',
        requestId: requestId.data,
        outcome,
      });
      if (!response.success) {
        this.options.onError?.(response.error);
        this.refuse(requestId.data, 'failed');
        return false;
      }
      return this.answer(response.data as Record<string, unknown>);
    };
    try {
      await bound.handle(frame.data, respond);
      if (!responded) this.refuse(requestId.data, 'failed');
    } catch (error) {
      this.options.onError?.(error);
      if (!responded) this.refuse(requestId.data, 'failed');
    }
  }

  private refuse(requestId: string, refusal: RelayedOperationCommonRefusal, message?: string) {
    this.answer({
      action: 'operation.response',
      requestId,
      outcome: relayedOperationRefusal(refusal, message),
    });
  }

  /**
   * The server knows an answer by its `requestId`, not by the connection that asked. So a call that
   * outlives its connection is answered on the next one.
   */
  private answer(frame: Record<string, unknown>) {
    if (this.stopped) return false;
    if (this.authenticated && this.send(frame)) return true;
    this.unsentAnswers.push(frame);
    return true;
  }

  private send(frame: Record<string, unknown>) {
    return this.socket ? this.sendOn(this.socket, frame) : false;
  }

  private sendOn(socket: WebSocket, frame: Record<string, unknown>) {
    if (socket !== this.socket || socket.readyState !== OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private now() {
    return this.options.now ? this.options.now() : Date.now();
  }

  private clearPongTimer() {
    if (!this.pongTimer) return;
    clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  private suspendReconnectMs(livenessMs = 2_000) {
    return Math.max(30_000, livenessMs * 3);
  }

  private sendPing(socket: WebSocket) {
    if (socket !== this.socket || !this.authenticated) return;
    const { sessionCount, checkIn } = this.options;
    const ping = { action: 'ping', sessionCount: sessionCount?.(), checkIn: checkIn?.() };
    if (!this.sendOn(socket, ping)) {
      this.dropDeadSocket(socket);
      return;
    }
    if (!this.pongTimer) {
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        const suspended = this.now() - this.lastTickAt >= this.suspendReconnectMs();
        this.dropDeadSocket(socket, suspended);
      }, this.options.pongTimeoutMs ?? 5_000);
    }
  }

  private checkLiveness(socket: WebSocket, livenessMs: number) {
    if (socket !== this.socket || !this.authenticated) return;
    const now = this.now();
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap >= this.suspendReconnectMs(livenessMs)) {
      // Process was frozen (e.g. Firecracker VM suspend/resume); replace the half-open socket now.
      this.dropDeadSocket(socket, true);
      return;
    }
    if (gap >= Math.max(livenessMs * 3, 5_000)) {
      this.sendPing(socket);
    }
  }

  private dropDeadSocket(socket: WebSocket, immediate = false) {
    if (socket !== this.socket) return;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Ignore errors closing an already dead transport.
    }
    this.disconnected(socket, immediate);
  }

  private disconnected(socket: WebSocket, immediate = false) {
    if (socket !== this.socket) return;
    this.socket = null;
    this.authenticated = false;
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.clearPongTimer();
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = null;
    for (const extension of this.extensions) extension.onDisconnected?.();
    this.streams.down();
    this.viewer?.down();
    if (this.stopped) return;
    this.options.onDisconnected?.();
    if (this.stopped || this.socket || this.retryTimer) return;
    if (!this.polling) void this.poll();
    if (immediate) {
      this.attempts = 0;
      this.retryTimer = setTimeout(() => this.connect(), 0);
      return;
    }
    const base = this.options.retryBaseMs ?? 1_000;
    const delay = Math.min(base * 2 ** this.attempts++, this.options.retryMaxMs ?? 30_000);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private async poll(generation = ++this.pollGeneration) {
    if (this.stopped || this.authenticated || generation !== this.pollGeneration) return;
    this.polling = true;
    try {
      const [inquiries, signets] = await Promise.all([
        installationInquiries(this.options.url, this.options.keyFile),
        installationSignets(this.options.url, this.options.keyFile),
      ]);
      if (!this.authenticated)
        await this.options.onSnapshot({
          ...inquiries,
          ...signets,
          dropped: [...inquiries.dropped, ...signets.dropped],
        });
    } catch (error) {
      this.options.onError?.(error);
    }
    if (this.stopped || this.authenticated || generation !== this.pollGeneration) return;
    this.pollTimer = setTimeout(() => void this.poll(generation), this.options.pollMs ?? 60_000);
  }

  private stopPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.polling = false;
    this.pollGeneration++;
  }

  private clearTimers() {
    this.stopPolling();
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.clearPongTimer();
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.pingTimer = null;
    this.livenessTimer = null;
    this.retryTimer = null;
  }
}
