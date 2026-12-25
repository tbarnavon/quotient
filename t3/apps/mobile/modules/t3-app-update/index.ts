import { type NativeModule, requireOptionalNativeModule } from "expo";

declare class AppUpdateModule extends NativeModule {
  /** Whether Android installs an update of this app without asking, so it can happen in the background. */
  canInstallSilently(): boolean;
  isNetworkMetered(): boolean;
  /** Keeps the APK only when its size and SHA-256 match. A matching earlier download is reused. */
  download(url: string, size: number, sha256: string): Promise<void>;
  /** Installs the downloaded APK. Success ends this process; it only settles by rejecting. */
  install(): Promise<void>;
}

/** Null on iOS, on the web and in builds made before the module existed. */
export const appUpdate = requireOptionalNativeModule<AppUpdateModule>("T3AppUpdate");
