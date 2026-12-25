import { type NativeModule, requireOptionalNativeModule } from "expo";

export type QuotientLinkPeer = {
  address: string;
  name: string;
  /** Null until `open` or `pair` has bound the loopback listener in this process. */
  port: number | null;
  online: boolean;
  open: boolean;
};

export type QuotientLinkErrorCode =
  | "ERR_LINK_INVALID"
  | "ERR_LINK_REFUSED"
  | "ERR_LINK_TIMEOUT"
  | "ERR_LINK_RELAY"
  | "ERR_LINK_UNKNOWN"
  | "ERR_LINK_STORAGE";

declare class QuotientLinkModule extends NativeModule<{ onChange: () => void }> {
  pair(link: string, name: string): Promise<{ address: string; name: string; port: number }>;
  open(address: string): Promise<{ port: number }>;
  forget(address: string): Promise<void>;
  list(): Promise<QuotientLinkPeer[]>;
}

/** Null on iOS, on the web and in builds made before the module existed. */
export const quotientLink = requireOptionalNativeModule<QuotientLinkModule>("T3QuotientLink");
