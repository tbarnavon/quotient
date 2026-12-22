import {
  QuotientDriver,
  QuotientNativeDrivers,
  type QuotientDriverEnv,
} from "@t3tools/provider-quotient/server/driver";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";

export type BuiltInDriversEnv = QuotientDriverEnv;
export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  QuotientDriver,
  ...QuotientNativeDrivers,
];
export type BuiltInUsageReadersEnv = never;
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [QuotientDriver];
