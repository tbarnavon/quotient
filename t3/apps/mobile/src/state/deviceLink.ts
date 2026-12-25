import { createDeviceLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/deviceLink";

import { connectionAtomRuntime } from "../connection/runtime";

export const deviceLinkEnvironment = createDeviceLinkEnvironmentAtoms(connectionAtomRuntime);
