import {
  type DataStreamFamily,
  type DataStreamHandlers,
  type DataStreamOptions,
  DataStreams,
} from './dataStreams';
import { type EventStreamHandlers, type EventStreamKey, EventStreams } from './eventStreams';

export type HolderStreamHandlers = {
  /** Errors go to its own `onError`, or to the socket's when it has none. */
  eventStreams?: EventStreamHandlers;
  onError?: (error: unknown) => void;
};

type AnyDataStreams = {
  up: () => void;
  down: () => void;
  receive: (frame: Record<string, unknown>) => boolean;
};

/**
 * The streams a holder keeps on one authorizing-server socket, event channels and any provider-specific data
 * stream families attached via `attach`: both sockets (`SignetSocket`, `InstallationSocket`) hold
 * them through this, and keep only how they name a stream and how they authenticate.
 */
export class HolderStreams {
  private readonly events: EventStreams | null;
  private readonly attached = new Set<AnyDataStreams>();
  private isUp = false;

  constructor(
    private readonly send: (frame: Record<string, unknown>) => void,
    private readonly handlers: HolderStreamHandlers,
    private readonly options: DataStreamOptions,
  ) {
    const { eventStreams, onError } = handlers;
    this.events = eventStreams
      ? new EventStreams(
          send,
          { ...eventStreams, onError: (error) => (eventStreams.onError ?? onError)?.(error) },
          options,
        )
      : null;
  }

  /** Attach a custom data-stream family to this socket's lifecycle and pacing. */
  attach<Key extends object, Snapshot, Append>(
    family: DataStreamFamily<Key, Snapshot, Append>,
    handlers: DataStreamHandlers<Key, Snapshot, Append>,
  ): DataStreams<Key, Snapshot, Append> {
    const stream = new DataStreams(
      family,
      this.send,
      {
        ...handlers,
        onError: (error) => (handlers.onError ?? this.handlers.onError)?.(error),
      },
      this.options,
    );
    this.attached.add(stream);
    if (this.isUp) stream.up();
    return stream;
  }

  /** The socket (re)authenticated: open everything held. */
  up() {
    this.isUp = true;
    this.events?.up();
    for (const stream of this.attached) stream.up();
  }

  /** The socket dropped: everything held is stale until it is back. */
  down() {
    this.isUp = false;
    this.events?.down();
    for (const stream of this.attached) stream.down();
  }

  /** Handle a frame if it belongs to a held kind of stream; true when it did. */
  receive(frame: Record<string, unknown>) {
    if (this.events?.receive(frame)) return true;
    for (const stream of this.attached) if (stream.receive(frame)) return true;
    return false;
  }

  openEventChannel(channel: EventStreamKey) {
    if (!this.events) throw Error('Pass eventStreams to hold event channels');
    this.events.open(channel);
  }

  leaveEventChannel(channel: EventStreamKey) {
    this.events?.leave(channel);
  }

  heldEventChannels(): EventStreamKey[] {
    return this.events?.held() ?? [];
  }
}
