import { createPhoneLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/phoneLink";

import { connectionAtomRuntime } from "../connection/runtime";

export const phoneLinkEnvironment = createPhoneLinkEnvironmentAtoms(connectionAtomRuntime);
