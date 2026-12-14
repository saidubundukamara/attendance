import { describe, expect, it } from "vitest";
import { retry } from "@/lib/retry";

describe("retry", () => {
  it("tries again until it works", async () => {
    let calls = 0;
    const result = await retry(async () => {
      if (++calls < 3) throw new Error("dropped");
      return "ok";
    }, 4, 0);
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("gives up after the last try", async () => {
    let calls = 0;
    await expect(
      retry(async () => {
        calls++;
        throw new Error("dropped");
      }, 3, 0),
    ).rejects.toThrow("dropped");
    expect(calls).toBe(3);
  });
});
