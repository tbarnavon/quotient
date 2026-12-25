import { quotientLink } from "../../modules/t3-quotient-link";

import type { QuotientLinkNative } from "./quotientLink";

/** The encrypted link's native module; null on iOS, the web, and Android builds made before it. */
export const quotientLinkNative: QuotientLinkNative | null = quotientLink;
