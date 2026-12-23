import { mSource, msg, plural, part } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVAL_UNITS = [
  [
    7 * DAY,
    msg("Every week"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} week`,
          other: part`${{ count }} weeks`,
        },
      )}`,
  ],
  [
    DAY,
    msg("Every day"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} day`,
          other: part`${{ count }} days`,
        },
      )}`,
  ],
  [
    HOUR,
    msg("Every hour"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} hour`,
          other: part`${{ count }} hours`,
        },
      )}`,
  ],
  [
    MINUTE,
    msg("Every minute"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} minute`,
          other: part`${{ count }} minutes`,
        },
      )}`,
  ],
  [
    1_000,
    msg("Every second"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} second`,
          other: part`${{ count }} seconds`,
        },
      )}`,
  ],
  [
    1,
    msg("Every millisecond"),
    ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} millisecond`,
          other: part`${{ count }} milliseconds`,
        },
      )}`,
  ],
] as const;

export function formatScheduledTaskInterval(
  everyMs: number,
  resolve: MessageResolver = mSource,
): string {
  let remaining = everyMs;
  const parts: string[] = [];
  for (const [size, every, amount] of INTERVAL_UNITS) {
    const count = Math.floor(remaining / size);
    if (count === 0) continue;
    if (count === 1 && remaining === everyMs && remaining === size) return resolve(every);
    parts.push(resolve(amount({ count })));
    remaining %= size;
  }
  return resolve(msg`Every ${{ duration: parts.join(" ") }}`);
}
