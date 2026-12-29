// HTTP to a paired computer's server over the encrypted link: ordinary requests on streams of the
// link, dialed by the computer's link address. There is no address or secret path to store.
// oxlint-disable effecttsgo/node-builtin-import -- raw Node HTTP over link streams.
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

/**
 * Stands where an address would. The name is reserved never to resolve (RFC 6761), and as plain
 * http it is refused wherever an address is given, so nothing can be sent here by naming it.
 */
export const PAIRED_COMPUTER_ORIGIN = "http://device-link.invalid";

class StreamAgent extends NodeHttp.Agent {
  private readonly connect: () => Promise<NodeStream.Duplex>;

  constructor(connect: () => Promise<NodeStream.Duplex>) {
    super({ keepAlive: false });
    this.connect = connect;
  }

  override createConnection(
    _options: NodeHttp.ClientRequestArgs,
    callback?: (error: Error | null, stream: NodeStream.Duplex) => void,
  ): undefined {
    const failed = undefined as unknown as NodeStream.Duplex;
    this.connect().then(
      (stream) => callback?.(null, stream),
      (error: unknown) =>
        callback?.(error instanceof Error ? error : new Error(String(error)), failed),
    );
    return undefined;
  }
}

/** A client whose every request travels on a stream from `connect`, whatever its URL says. */
export const make = (
  connect: () => Promise<NodeStream.Duplex>,
): Effect.Effect<HttpClient.HttpClient> =>
  Effect.suspend(() => {
    const agent = new StreamAgent(connect);
    return NodeHttpClient.makeNodeHttp.pipe(
      Effect.provideService(NodeHttpClient.HttpAgent, {
        http: agent,
        // Never used: the origin is plain http inside the encrypted stream.
        https: agent as never,
      }),
    );
  });
