import { beforeEach, describe, expect, it } from "vitest";

import {
  resetUsage,
  SCANS_PER_BUSINESS,
  SCANS_PER_USER,
  scanLimits,
  takeUse,
  waitText,
} from "./usage-limit";

const MINUTE = 60_000;

beforeEach(resetUsage);

describe("scan limits (#7307)", () => {
  it("lets one person scan 30 receipts in 10 minutes", () => {
    const olive = scanLimits("olive", "biz");
    for (let i = 0; i < SCANS_PER_USER; i += 1) expect(takeUse(olive, 0)).toBe(0);
    expect(takeUse(olive, 4 * MINUTE)).toBe(6 * 60);
    // A colleague has their own count, and the window ends by itself.
    expect(takeUse(scanLimits("mike", "biz"), 4 * MINUTE)).toBe(0);
    expect(takeUse(olive, 10 * MINUTE)).toBe(0);
  });

  it("lets one business scan 200 receipts a day, whoever scans", () => {
    for (let i = 0; i < SCANS_PER_BUSINESS; i += 1) {
      expect(takeUse(scanLimits(`person-${i}`, "biz"), 0)).toBe(0);
    }
    expect(takeUse(scanLimits("olive", "biz"), 0)).toBe(24 * 60 * 60);
    expect(takeUse(scanLimits("olive", "other"), 0)).toBe(0);
    expect(takeUse(scanLimits("olive", "biz"), 24 * 60 * MINUTE)).toBe(0);
  });

  it("doesn't count a refused use against the other limit", () => {
    const small = { key: "small", max: 1, windowMs: MINUTE };
    const big = { key: "big", max: 2, windowMs: MINUTE };
    expect(takeUse([small, big], 0)).toBe(0);
    expect(takeUse([small, big], 0)).toBe(60);
    expect(takeUse([small, big], 0)).toBe(60);
    expect(takeUse([big], 0)).toBe(0);
  });
});

describe("waitText", () => {
  it("rounds up to whole minutes and hours", () => {
    expect(waitText(5)).toBe("in 1 minute");
    expect(waitText(200)).toBe("in 4 minutes");
    expect(waitText(3600)).toBe("in 1 hour");
    expect(waitText(3700)).toBe("in 2 hours");
  });
});
