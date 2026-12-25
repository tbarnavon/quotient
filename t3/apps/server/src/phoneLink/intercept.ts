// The device links take some requests before the application sees them: the paths to paired
// computers, the device-to-device API, and requests over the tunnel of a device that is not
// allowed. They are answered on the raw Node server, so no request log or trace holds a secret.
// oxlint-disable effecttsgo/node-builtin-import -- a raw Node server hook.
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

export interface DeviceLinkInterceptor {
  readonly handleRequest: (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) => boolean;
  readonly handleUpgrade: (
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ) => boolean;
}

let interceptor: DeviceLinkInterceptor | undefined;

export function setDeviceLinkInterceptor(value: DeviceLinkInterceptor | undefined): void {
  interceptor = value;
}

/** Lets the device links answer their requests first. Applied outermost to the HTTP server. */
export function interceptDeviceLinkRequests<T extends NodeHttp.Server>(server: T): T {
  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    const current = interceptor;
    if (current !== undefined) {
      try {
        if (
          event === "request" &&
          current.handleRequest(
            args[0] as NodeHttp.IncomingMessage,
            args[1] as NodeHttp.ServerResponse,
          )
        ) {
          return true;
        }
        if (
          event === "upgrade" &&
          current.handleUpgrade(
            args[0] as NodeHttp.IncomingMessage,
            args[1] as NodeStream.Duplex,
            args[2] as Buffer,
          )
        ) {
          return true;
        }
      } catch {
        // Closed rather than passed on: the check may have been the one that refuses it.
        if (event === "request") {
          const response = args[1] as NodeHttp.ServerResponse;
          if (response.headersSent) response.destroy();
          else response.writeHead(500, { "content-length": 0 }).end();
        } else if (event === "upgrade") {
          (args[1] as NodeStream.Duplex).destroy();
        }
        return true;
      }
    }
    return emit(event, ...args);
  };
  return server;
}
