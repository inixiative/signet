import { z } from 'zod';

/**
 * Why Kingdom closed a holder's stream (sent on `closed` and `openRejected`). `revoked`, `revised`,
 * `expired` and `enrollmentRevoked` are about the holder's own Signet and nothing else. Whatever
 * changed elsewhere (a Signet it was issued from, a budget) closes as `unauthorized`, with no
 * further reason, and only when nothing admits the stream any more.
 */
export const dataStreamWireCloseReasonSchema = z.enum([
  /** The holder closed it. */
  'left',
  'revoked',
  /** Any revision of the holder's Signet closes the stream; the holder reopens under the new one. */
  'revised',
  'enrollmentRevoked',
  'expired',
  'hostOffline',
  /** The 45 s re-authorize sweep no longer admits the stream. */
  'unauthorized',
  /** No `renewPresentation` arrived before the socket's access token expired. */
  'presentationExpired',
]);
export type DataStreamWireCloseReason = z.infer<typeof dataStreamWireCloseReasonSchema>;

/** Why a stream ended; `rejected` when Kingdom refused the open without a reason, null when it gave none. */
export type DataStreamCloseReason = DataStreamWireCloseReason | 'rejected' | null;

/**
 * The closes a stream is reopened after, so it has not ended: the holder's Signet was revised (it
 * reopens under the new revision), the socket's presentation lapsed (it re-presents first), or the
 * host is offline (it retries with backoff). Every other close ends the stream.
 */
export const reopenedCloseReasons = [
  'revised',
  'presentationExpired',
  'hostOffline',
] as const satisfies readonly DataStreamWireCloseReason[];
export type ReopenedCloseReason = (typeof reopenedCloseReasons)[number];
export const closeIsReopened = (reason: DataStreamCloseReason): reason is ReopenedCloseReason =>
  (reopenedCloseReasons as readonly unknown[]).includes(reason);

/** A break in a stream's `seq`: the last one seen, and the one that arrived after it. */
export type DataStreamGap = { after: number; seq: number };

/**
 * What tells one family of Kingdom data streams from another; the rest (opening, Kingdom's control
 * frames, retry, re-presenting) is the same for all of them.
 */
export type DataStreamFamily<Key extends object, Snapshot, Append> = {
  name: (key: Key) => string;
  /** Whether a stream name belongs to this family. */
  owns: (stream: string) => boolean;
  /**
   * Read a snapshot's payload. Null when it can't be read at all: the stream is then left, never
   * reopened. `problem` reports what was left out of a snapshot that is kept.
   */
  snapshot: (payload: unknown) => { snapshot: Snapshot; problem?: string } | null;
  /** Read one append; null when it can't be read (reported, and the stream goes on). */
  append: (type: string, payload: unknown) => Append | null;
  /**
   * What the snapshot holds decides what a `seq` means.
   * - `resync`: the snapshot is the state up to its `seq`. An append at or below the last `seq` is
   *   already in it and is skipped, and a jump re-opens for a fresh snapshot, which holds whatever
   *   was missed.
   * - `deliver`: the snapshot holds nothing, so nothing is ever already in it and nothing can be
   *   read again. Every append is delivered, and a `seq` that isn't the next one (a jump, or a
   *   count that went back) is reported (`onGap`) beside the append that showed it.
   */
  gap: 'resync' | 'deliver';
};

export type DataStreamHandlers<Key extends object, Snapshot, Append> = {
  onSnapshot: (key: Key, snapshot: Snapshot) => void | Promise<void>;
  onAppend: (key: Key, append: Append, seq: number) => void | Promise<void>;
  /** Only a `deliver` family reports gaps; a `resync` family reopens instead. */
  onGap?: (key: Key, gap: DataStreamGap) => void;
  onClosed?: (key: Key, reason: DataStreamCloseReason) => void;
  /** Kingdom closed the stream for a reason it is reopened after; nothing is heard until it opens. */
  onReopening?: (key: Key, reason: ReopenedCloseReason) => void;
  onError?: (error: unknown) => void;
};

export type DataStreamOptions = {
  retryBaseMs?: number;
  /** An open Kingdom never answers is sent again after this long (a relay waits up to its operation's timeout). */
  openTimeoutMs?: number;
  /** Kingdom closed a stream because the socket's presentation lapsed: re-present, then reopen. */
  onPresentationExpired?: () => void;
  /**
   * Opens sent per window; the rest wait their turn. Kingdom closes a socket that sends more than
   * 120 frames in ten seconds and refuses frames beyond 32 queued, so a holder of many streams
   * that opened them all at once after every reconnect would never stay connected.
   */
  openBurst?: number;
  openWindowMs?: number;
  /**
   * The most frames that may wait on the handlers (1,000 unless set). Past it appends are dropped
   * and reported (`onError`) until the handlers catch up: a `resync` stream then reopens for a
   * fresh snapshot, a `deliver` stream reports the gap, at the next append or once the handlers
   * have caught up, whichever comes first. Kingdom's control frames and snapshots are few and
   * always wait.
   */
  maxQueuedFrames?: number;
};

const reasonSchema = dataStreamWireCloseReasonSchema.optional().catch(undefined);
const controlFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('opened'), stream: z.string() }),
  z.object({ type: z.literal('openRejected'), stream: z.string(), reason: reasonSchema }),
  z.object({ type: z.literal('closed'), stream: z.string(), reason: reasonSchema }),
  z.object({ type: z.literal('resync'), stream: z.string() }),
  z.object({
    type: z.literal('error'),
    action: z.string(),
    stream: z.string(),
    retryable: z.boolean(),
  }),
]);
const dataFrameSchema = z.discriminatedUnion('action', [
  z.object({
    category: z.literal('data'),
    action: z.literal('snapshot'),
    stream: z.string(),
    seq: z.number().int(),
    payload: z.unknown(),
  }),
  z.object({
    category: z.literal('data'),
    action: z.literal('append'),
    stream: z.string(),
    seq: z.number().int(),
    type: z.string(),
    payload: z.unknown(),
  }),
]);

type StreamState<Key> = {
  key: Key;
  lastSeq: number | null;
  attempts: number;
  /** A `revised` close was already answered with an immediate reopen that hasn't opened yet. */
  reopenedAtOnce: boolean;
  /** The `seq` of the last append dropped because the handlers were behind, until it has shown. */
  missed: number | null;
  /** An open is on the wire; a resync or retry meanwhile waits for its answer, not a second open. */
  pending: boolean;
  /** Something asked for a fresh snapshot while an open was pending: open again once it answers. */
  again: boolean;
};

/**
 * One family of a holder's streams on one Kingdom socket, as Kingdom's data-stream primitive and
 * its web client run them (Kingdom `docs/claude/WEBSOCKETS.md`, `packages/ui/src/lib/ws/
 * createApiWebsocket.ts`, which isn't published): one open in flight per stream, a snapshot
 * carrying `seq`, then appends. What a repeated or jumped `seq` means is the family's (`gap`). No
 * replay. Frames are handled one at a time, so an append never overtakes the snapshot before it.
 * The socket that owns it sends and re-authenticates.
 */
export class DataStreams<Key extends object, Snapshot, Append> {
  private readonly streams = new Map<string, StreamState<Key>>();
  /** Closes this holder sent and Kingdom hasn't acknowledged yet, per stream (answered in order). */
  private readonly leaving = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private overflowing = false;
  private ready = false;
  /** Streams whose open waits for the next window, in the order they asked. */
  private readonly waiting = new Set<string>();
  private opensThisWindow = 0;
  private windowTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly family: DataStreamFamily<Key, Snapshot, Append>,
    private readonly send: (frame: Record<string, unknown>) => void,
    private readonly handlers: DataStreamHandlers<Key, Snapshot, Append>,
    private readonly options: DataStreamOptions = {},
  ) {}

  /** The streams this holder holds open, or is opening. */
  held(): Key[] {
    return [...this.streams.values()].map((state) => ({ ...state.key }));
  }

  /** Open a stream now, or once the socket is authenticated. */
  open(key: Key) {
    const stream = this.family.name(key);
    if (this.streams.has(stream)) return;
    this.streams.set(stream, {
      key: { ...key },
      lastSeq: null,
      attempts: 0,
      reopenedAtOnce: false,
      missed: null,
      pending: false,
      again: false,
    });
    this.sendOpen(stream);
  }

  /** Leave a stream: Kingdom closes it. */
  leave(key: Key) {
    const stream = this.family.name(key);
    if (!this.streams.delete(stream)) return;
    this.clearTimer(stream);
    this.waiting.delete(stream);
    if (!this.ready) return;
    this.leaving.set(stream, (this.leaving.get(stream) ?? 0) + 1);
    this.send({ action: 'close', stream });
  }

  /** The socket (re)authenticated: open every held stream for a fresh snapshot. */
  up() {
    this.ready = true;
    for (const stream of this.streams.keys()) this.sendOpen(stream);
  }

  /** The socket dropped: everything held is stale until the next snapshot. */
  down() {
    this.ready = false;
    this.leaving.clear();
    this.waiting.clear();
    this.opensThisWindow = 0;
    if (this.windowTimer) clearTimeout(this.windowTimer);
    this.windowTimer = null;
    for (const stream of [...this.timers.keys()]) this.clearTimer(stream);
    for (const state of this.streams.values()) {
      state.lastSeq = null;
      state.missed = null;
      state.pending = false;
      state.again = false;
    }
  }

  /** Handle a frame if it belongs to a stream of this family; true when it did. */
  receive(frame: Record<string, unknown>): boolean {
    if (typeof frame.stream !== 'string' || !this.family.owns(frame.stream)) return false;
    if (frame.category === 'data' && frame.action === 'append' && this.overflows(frame))
      return true;
    this.queued++;
    this.queue = this.queue
      .then(() => this.handle(frame))
      .catch((error) => this.report(error))
      .finally(() => {
        if (--this.queued === 0) this.caughtUp();
      });
    return true;
  }

  // A handler slower than Kingdom would grow the queue without end. The dropped append shows as a
  // break in `seq` on the next one handled, or in `caughtUp` when none follows.
  private overflows(frame: Record<string, unknown>) {
    const full = this.queued >= atLeastOne(this.options.maxQueuedFrames, 1_000);
    if (full && !this.overflowing)
      this.report(
        Error(`${frame.stream}: handlers are behind; appends are dropped until they catch up`),
      );
    this.overflowing = full;
    const state = full ? this.streams.get(String(frame.stream)) : undefined;
    if (state && typeof frame.seq === 'number') state.missed = frame.seq;
    return full;
  }

  // Dropped appends that no later append showed: a `resync` stream reopens for a fresh snapshot,
  // a `deliver` stream reports them as a gap.
  private caughtUp() {
    for (const [stream, state] of this.streams) {
      const missed = state.missed;
      if (missed === null) continue;
      state.missed = null;
      if (this.family.gap === 'resync') this.reopen(stream);
      else if (state.lastSeq !== null) {
        const gap = { after: state.lastSeq, seq: missed };
        state.lastSeq = missed;
        this.notify(() => this.handlers.onGap?.(state.key, gap));
      }
    }
  }

  // A handler declared to return nothing may still be async: a rejection is reported, not lost.
  private notify(call: () => unknown) {
    try {
      settled(call(), (error) => this.report(error));
    } catch (error) {
      this.report(error);
    }
  }

  // A reporter that throws must not stop the work around it: the queue would reject and every
  // later frame be skipped, or a snapshot be left half handled.
  private report(error: unknown) {
    try {
      settled(this.handlers.onError?.(error), () => {});
    } catch {}
  }

  private async handle(frame: Record<string, unknown>) {
    if (frame.category === 'data') {
      const data = dataFrameSchema.safeParse(frame);
      if (!data.success) return this.report(data.error);
      return this.data(data.data);
    }
    const control = controlFrameSchema.safeParse(frame);
    if (!control.success) return this.report(control.error);
    this.control(control.data);
  }

  private control(frame: z.infer<typeof controlFrameSchema>) {
    const state = this.streams.get(frame.stream);
    switch (frame.type) {
      case 'opened':
        if (state) this.openedAgain(state);
        return;
      case 'resync':
        return this.reopen(frame.stream);
      case 'error':
        if (!state || frame.action !== 'open') return;
        this.answered(frame.stream, state);
        if (frame.retryable) return this.retry(frame.stream, state);
        return this.end(frame.stream, 'rejected');
      case 'openRejected':
        if (state) this.answered(frame.stream, state);
        return this.closedBy(frame.stream, frame.reason ?? 'rejected');
      case 'closed':
        // Our own close is only acknowledged (no reason, or `left`); a close with any other reason,
        // or one we didn't ask for, is Kingdom ending the stream.
        if ((frame.reason ?? 'left') === 'left' && this.acknowledge(frame.stream)) return;
        return this.closedBy(frame.stream, frame.reason ?? null);
    }
  }

  private closedBy(stream: string, reason: DataStreamCloseReason) {
    const state = this.streams.get(stream);
    if (!state) return;
    if (!closeIsReopened(reason)) return this.end(stream, reason);
    this.notify(() => this.handlers.onReopening?.(state.key, reason));
    if (reason === 'presentationExpired') {
      // The socket re-presents; `up()` then reopens everything held.
      state.lastSeq = null;
      this.options.onPresentationExpired?.();
      return;
    }
    // A revision is usually ready at once; a Kingdom that refuses that reopen too is backed off.
    if (reason === 'hostOffline' || state.reopenedAtOnce) return this.retry(stream, state);
    state.reopenedAtOnce = true;
    this.reopen(stream);
  }

  private openedAgain(state: StreamState<Key>) {
    state.attempts = 0;
    state.reopenedAtOnce = false;
  }

  private async data(frame: z.infer<typeof dataFrameSchema>) {
    const state = this.streams.get(frame.stream);
    if (!state) return;
    if (frame.action === 'snapshot') {
      this.answered(frame.stream, state);
      const read = this.family.snapshot(frame.payload);
      if (!read) return this.abandon(state, Error(`${frame.stream}: unreadable snapshot`));
      if (read.problem) this.report(Error(`${frame.stream}: ${read.problem}`));
      state.lastSeq = frame.seq;
      this.openedAgain(state);
      await this.handlers.onSnapshot(state.key, read.snapshot);
      if (state.again) {
        state.again = false;
        this.reopen(frame.stream);
      }
      return;
    }
    if (state.missed !== null && frame.seq > state.missed) state.missed = null;
    if (this.family.gap === 'resync') {
      if (state.lastSeq === null || frame.seq <= state.lastSeq) return;
      if (frame.seq > state.lastSeq + 1) return this.reopen(frame.stream);
      state.lastSeq = frame.seq;
    } else if (state.lastSeq !== null) {
      if (frame.seq !== state.lastSeq + 1 && frame.seq !== state.lastSeq) {
        const gap = { after: state.lastSeq, seq: frame.seq };
        this.notify(() => this.handlers.onGap?.(state.key, gap));
      }
      state.lastSeq = frame.seq;
    }
    const append = this.family.append(frame.type, frame.payload);
    if (append === null)
      return this.report(Error(`${frame.stream}: unreadable ${frame.type} append`));
    await this.handlers.onAppend(state.key, append, frame.seq);
  }

  private sendOpen(stream: string) {
    const state = this.streams.get(stream);
    if (!state || !this.ready) return;
    if (state.pending) {
      state.again = true;
      return;
    }
    if (!this.takeOpenTurn()) {
      this.waiting.add(stream);
      return;
    }
    this.waiting.delete(stream);
    state.pending = true;
    state.lastSeq = null;
    state.missed = null;
    this.send({ action: 'open', stream });
    this.setTimer(stream, this.options.openTimeoutMs ?? 30_000, () => {
      state.pending = false;
      this.reopen(stream);
    });
  }

  private takeOpenTurn() {
    if (this.windowTimer === null) {
      this.opensThisWindow = 0;
      this.windowTimer = setTimeout(
        () => {
          this.windowTimer = null;
          for (const stream of [...this.waiting]) this.sendOpen(stream);
        },
        atLeastOne(this.options.openWindowMs, 2_500),
      );
      this.windowTimer.unref?.();
    }
    if (this.opensThisWindow >= atLeastOne(this.options.openBurst, 10)) return false;
    this.opensThisWindow++;
    return true;
  }

  private answered(stream: string, state: StreamState<Key>) {
    state.pending = false;
    this.clearTimer(stream);
  }

  private acknowledge(stream: string) {
    const pending = this.leaving.get(stream) ?? 0;
    if (pending === 0) return false;
    if (pending === 1) this.leaving.delete(stream);
    else this.leaving.set(stream, pending - 1);
    return true;
  }

  // Until the next snapshot, a `resync` family's appends on the wire are already in it.
  private reopen(stream: string) {
    const state = this.streams.get(stream);
    if (!state) return;
    state.lastSeq = null;
    this.sendOpen(stream);
  }

  private retry(stream: string, state: StreamState<Key>) {
    const delay = Math.min((this.options.retryBaseMs ?? 1_000) * 2 ** state.attempts++, 30_000);
    this.setTimer(stream, delay, () => this.reopen(stream));
  }

  private setTimer(stream: string, delay: number, fire: () => void) {
    this.clearTimer(stream);
    this.timers.set(
      stream,
      setTimeout(() => {
        this.timers.delete(stream);
        fire();
      }, delay),
    );
  }

  private clearTimer(stream: string) {
    const timer = this.timers.get(stream);
    if (timer) clearTimeout(timer);
    this.timers.delete(stream);
  }

  // Re-opening an unreadable snapshot would read (and meter) the same thing again: leave instead.
  private abandon(state: StreamState<Key>, error: unknown) {
    this.report(error);
    this.leave(state.key);
    this.notify(() => this.handlers.onClosed?.(state.key, null));
  }

  private end(stream: string, reason: DataStreamCloseReason) {
    const state = this.streams.get(stream);
    if (!state) return;
    this.streams.delete(stream);
    this.clearTimer(stream);
    this.waiting.delete(stream);
    this.notify(() => this.handlers.onClosed?.(state.key, reason));
  }
}

// A handler typed to return nothing may still return a promise or a thenable.
const settled = (returned: unknown, rejected: (error: unknown) => void) => {
  const then = (returned as { then?: unknown } | null | undefined)?.then;
  if (typeof then === 'function') then.call(returned, undefined, rejected);
};

// An option that isn't a usable number (NaN, Infinity, zero, negative) would switch pacing off.
const atLeastOne = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(1, value) : fallback;
