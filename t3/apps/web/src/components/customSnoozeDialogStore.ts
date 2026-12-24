import { create } from "zustand";

export type SnoozeChoice = { readonly snoozedUntil: string };
/** What the picked time is for, which only changes the dialog's words. */
export type SnoozePurpose = "snooze" | "send";
type Request = {
  readonly purpose: SnoozePurpose;
  readonly resolve: (choice: SnoozeChoice | null) => void;
};

export const useCustomSnoozeRequest = create<{ request: Request | null }>(() => ({
  request: null,
}));

export function requestCustomSnooze(
  purpose: SnoozePurpose = "snooze",
): Promise<SnoozeChoice | null> {
  useCustomSnoozeRequest.getState().request?.resolve(null);
  return new Promise((resolve) =>
    useCustomSnoozeRequest.setState({ request: { purpose, resolve } }),
  );
}

export function finishCustomSnooze(choice: SnoozeChoice | null) {
  const request = useCustomSnoozeRequest.getState().request;
  useCustomSnoozeRequest.setState({ request: null });
  request?.resolve(choice);
}
