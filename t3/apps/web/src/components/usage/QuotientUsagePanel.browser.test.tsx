import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { QuotientUsageReport } from "./QuotientUsagePanel";

it("shows mode outcomes, measured and estimated tokens, and the subscription reset", async () => {
  await using screen = await render(
    <QuotientUsageReport
      report={{
        period: { from: 0, to: 10000 },
        modes: [
          {
            mode: "efficient",
            runs: 5,
            completed: 3,
            failed: 2,
            cancelled: 0,
            elapsedSamples: 5,
            averageElapsedMs: 2000,
            measuredTokens: 110,
            estimatedTokens: 240,
          },
          {
            mode: "fast",
            runs: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            elapsedSamples: 0,
            averageElapsedMs: null,
            measuredTokens: 0,
            estimatedTokens: 0,
          },
        ],
        subscriptions: [
          {
            provider: "claude",
            account: "backup",
            measuredTokens: 400,
            estimatedTokens: 0,
            windows: [
              {
                window: "five_hour",
                percent: 84,
                resetsAt: Date.parse("2026-03-08T15:00:00Z"),
                limited: false,
                source: "cli",
              },
            ],
          },
        ],
      }}
    />,
  );
  const efficient = screen.getByRole("article").filter({ hasText: "Efficient" });
  await expect.element(efficient.getByText("Failed", { exact: true })).toBeVisible();
  await expect.element(efficient.getByText("2", { exact: true })).toBeVisible();
  await expect.element(efficient.getByText("110", { exact: true })).toBeVisible();
  await expect.element(efficient.getByText("240", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("No finished runs in this period.")).toBeVisible();
  await expect.element(screen.getByText(/84\.0%.*Resets/)).toBeVisible();
});
