import { Connection, Origin, Path, type Announce } from '@moq/net';

export interface MoqDialRecord {
  url: string;
  options: Record<string, unknown> | undefined;
  closeRemote: (closeCode: number, reason?: string) => void;
}

interface BidiPair {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

class LoopbackWebTransport {
  public readonly ready: Promise<void>;
  public readonly closed: Promise<{ closeCode?: number; reason?: string }>;
  public readonly protocol: string;
  public readonly reliability = 'supports-unreliable' as const;
  public readonly incomingBidirectionalStreams: ReadableStream<BidiPair>;
  public readonly incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
  public readonly datagrams: {
    maxDatagramSize: number;
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  };

  private peer!: LoopbackWebTransport;
  private resolveClosed!: (info: { closeCode?: number; reason?: string }) => void;
  private bidiCtrl!: ReadableStreamDefaultController<BidiPair>;
  private uniCtrl!: ReadableStreamDefaultController<ReadableStream<Uint8Array>>;
  private closedFlag = false;

  constructor(
    protocol: string,
    datagramIn: ReadableStream<Uint8Array>,
    datagramOut: WritableStream<Uint8Array>,
  ) {
    this.protocol = protocol;
    this.ready = Promise.resolve();
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    this.incomingBidirectionalStreams = new ReadableStream<BidiPair>({
      start: (c) => {
        this.bidiCtrl = c;
      },
    });
    this.incomingUnidirectionalStreams = new ReadableStream<ReadableStream<Uint8Array>>({
      start: (c) => {
        this.uniCtrl = c;
      },
    });
    this.datagrams = {
      maxDatagramSize: 1200,
      readable: datagramIn,
      writable: datagramOut,
    };
  }

  public link(peer: LoopbackWebTransport): void {
    this.peer = peer;
  }

  public async createBidirectionalStream(): Promise<BidiPair> {
    if (this.closedFlag || this.peer.closedFlag) {
      throw new Error('LoopbackWebTransport is closed');
    }
    const outbound = new TransformStream<Uint8Array, Uint8Array>();
    const inbound = new TransformStream<Uint8Array, Uint8Array>();
    this.peer.bidiCtrl.enqueue({ readable: outbound.readable, writable: inbound.writable });
    return { readable: inbound.readable, writable: outbound.writable };
  }

  public async createUnidirectionalStream(): Promise<WritableStream<Uint8Array>> {
    if (this.closedFlag || this.peer.closedFlag) {
      throw new Error('LoopbackWebTransport is closed');
    }
    const channel = new TransformStream<Uint8Array, Uint8Array>();
    this.peer.uniCtrl.enqueue(channel.readable);
    return channel.writable;
  }

  public close(info?: { closeCode?: number; reason?: string }): void {
    const payload = { closeCode: info?.closeCode ?? 0, reason: info?.reason ?? '' };
    this.finishLocal(payload);
    this.peer?.finishLocal(payload);
  }

  private finishLocal(info: { closeCode?: number; reason?: string }): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    try {
      this.bidiCtrl.close();
    } catch (err) {
      console.debug('[relay-test] bidi controller already closed:', err);
    }
    try {
      this.uniCtrl.close();
    } catch (err) {
      console.debug('[relay-test] uni controller already closed:', err);
    }
    this.resolveClosed(info);
  }
}

function createLoopbackPair(protocol: string): [LoopbackWebTransport, LoopbackWebTransport] {
  const c2sDg = new TransformStream<Uint8Array, Uint8Array>();
  const s2cDg = new TransformStream<Uint8Array, Uint8Array>();
  const client = new LoopbackWebTransport(protocol, s2cDg.readable, c2sDg.writable);
  const server = new LoopbackWebTransport(protocol, c2sDg.readable, s2cDg.writable);
  client.link(server);
  server.link(client);
  return [client, server];
}

export function stubChromeUserAgent(): () => void {
  const origDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
  const origOwn = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    get: () =>
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  });
  return () => {
    if (origOwn) {
      Object.defineProperty(navigator, 'userAgent', origOwn);
    } else if (origDesc) {
      delete (navigator as unknown as Record<string, unknown>).userAgent;
    }
  };
}

interface RoomRelayHub {
  ingest: Origin.Producer;
  fanout: Origin.Producer;
  announced: Announce.Consumer;
  claims: Map<Path.Valid, { claim: Origin.Claim; req: Origin.Requesting }>;
  close: () => void;
}

function createRoomRelayHub(): RoomRelayHub {
  const ingest = new Origin.Producer();
  const fanout = new Origin.Producer();
  const announced = ingest.announced(Path.from('peer'));
  const claims = new Map<Path.Valid, { claim: Origin.Claim; req: Origin.Requesting }>();
  let closed = false;

  void (async () => {
    try {
      for (;;) {
        const ev = await announced.next();
        if (!ev || closed) break;
        if (ev.kind === 'present') {
          if (claims.has(ev.prefix)) continue;
          const req = ingest.request(ev.prefix);
          const claim = fanout.claim(ev.prefix);
          claims.set(ev.prefix, { claim, req });
          void (async () => {
            try {
              const bc = await req.broadcast();
              for await (const incoming of claim.requested()) {
                incoming.serve(bc.clone());
              }
            } catch (err) {
              console.debug('[relay-test] claim bridge ended:', err);
            }
          })();
        } else if (ev.kind === 'absent') {
          const entry = claims.get(ev.prefix);
          if (entry) {
            claims.delete(ev.prefix);
            entry.claim.close();
            entry.req.close();
          }
        }
      }
    } catch (err) {
      console.debug('[relay-test] announce bridge ended:', err);
    }
  })();

  return {
    ingest,
    fanout,
    announced,
    claims,
    close: () => {
      if (closed) return;
      closed = true;
      announced.close();
      for (const { claim, req } of claims.values()) {
        claim.close();
        req.close();
      }
      claims.clear();
      fanout.close();
      ingest.close();
    },
  };
}

/**
 * Real in-process `@moq/net` relay speaking genuine `moq-lite-07` over an in-memory
 * `WebTransport` loopback pair (zero mocked wire frames).
 */
export function createInMemoryMoqRelay(opts?: { failReady?: boolean }) {
  const records: MoqDialRecord[] = [];
  const hubsByPath = new Map<string, RoomRelayHub>();
  const sessions: Connection.Session[] = [];

  const getHub = (pathname: string): RoomRelayHub => {
    let hub = hubsByPath.get(pathname);
    if (!hub) {
      hub = createRoomRelayHub();
      hubsByPath.set(pathname, hub);
    }
    return hub;
  };

  const getOrigin = (pathname: string): Origin.Producer => getHub(pathname).ingest;

  class InMemoryMoqWebTransport {
    public readonly ready: Promise<void>;
    public readonly closed: Promise<{ closeCode?: number; reason?: string }>;
    public readonly protocol: string;
    public readonly reliability = 'supports-unreliable' as const;
    public readonly incomingBidirectionalStreams: ReadableStream<BidiPair>;
    public readonly incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>;
    public readonly datagrams: LoopbackWebTransport['datagrams'];
    private readonly clientSide: LoopbackWebTransport;

    constructor(urlInput: string | URL, wtOptions?: Record<string, unknown>) {
      const urlStr = typeof urlInput === 'string' ? urlInput : urlInput.toString();
      const parsed = new URL(urlStr);
      const offered = Array.isArray(wtOptions?.protocols)
        ? (wtOptions.protocols as string[])
        : ['moq-lite-07'];
      const chosen = offered.includes('moq-lite-07') ? 'moq-lite-07' : offered[0] ?? 'moq-lite-07';

      const [client, server] = createLoopbackPair(chosen);
      this.clientSide = client;
      this.protocol = chosen;
      this.incomingBidirectionalStreams = client.incomingBidirectionalStreams;
      this.incomingUnidirectionalStreams = client.incomingUnidirectionalStreams;
      this.datagrams = client.datagrams;
      this.closed = client.closed;

      records.push({
        url: urlStr,
        options: wtOptions,
        closeRemote: (closeCode: number, reason = '') => {
          server.close({ closeCode, reason });
        },
      });

      if (opts?.failReady) {
        this.ready = Promise.reject(new Error('QUIC handshake blocked'));
        client.close({ closeCode: 1, reason: 'QUIC handshake blocked' });
        return;
      }

      this.ready = client.ready;
      const hub = getHub(parsed.pathname || '/');
      void Connection.accept({
        transport: server as unknown as WebTransport,
        url: parsed,
        versions: ['moq-lite-07', 'moq-lite-06', 'moq-lite-05'],
        publish: hub.fanout.consume(),
        consume: hub.ingest,
        implementation: 'in-memory-moq-relay/0.22',
      })
        .then((session) => {
          sessions.push(session);
        })
        .catch((err) => {
          console.debug('[relay-test] server accept ended:', err);
        });
    }

    public createBidirectionalStream(): Promise<BidiPair> {
      return this.clientSide.createBidirectionalStream();
    }

    public createUnidirectionalStream(): Promise<WritableStream<Uint8Array>> {
      return this.clientSide.createUnidirectionalStream();
    }

    public close(info?: { closeCode?: number; reason?: string }): void {
      this.clientSide.close(info);
    }
  }

  const dispose = () => {
    for (const s of sessions.splice(0)) {
      try {
        s.abort();
      } catch (err) {
        console.debug('[relay-test] session abort error:', err);
      }
    }
    for (const hub of hubsByPath.values()) {
      try {
        hub.close();
      } catch (err) {
        console.debug('[relay-test] hub close error:', err);
      }
    }
    hubsByPath.clear();
  };

  return {
    WebTransport: InMemoryMoqWebTransport as unknown as typeof WebTransport,
    records,
    getOrigin,
    dispose,
  };
}
