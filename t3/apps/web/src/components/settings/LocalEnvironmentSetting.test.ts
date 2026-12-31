import { it, expect } from "vite-plus/test";
import { localControls } from "./LocalEnvironmentSetting";
it("keeps the switch off until ready and offers cancellation or retry", () => {
  for (const phase of ["checking", "downloading", "installing", "starting"])
    expect(localControls(phase, "")).toMatchObject({ checked: false, busy: true, cancel: true });
  expect(localControls("ready", "").checked).toBe(true);
  expect(localControls("stopping", "")).toMatchObject({ checked: true, busy: true, cancel: false });
  expect(localControls("off", "daemon")).toMatchObject({ checked: false, retry: true });
  expect(localControls("off", "").retry).toBe(false);
});
