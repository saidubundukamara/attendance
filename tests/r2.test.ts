import { describe, expect, it } from "vitest";
import { newFileKey, parseFileKey } from "@/lib/r2";
import { fileUrl, folderUrl, isR2Id } from "@/lib/storage";

describe("R2 keys", () => {
  it("round-trips a file key to its folder and name", () => {
    const key = newFileKey("submissions/BICT2101 - Web/Assignment 1", "5191 - Ann B - essay (final).pdf");
    expect(parseFileKey(key)).toEqual({
      folder: "submissions/BICT2101 - Web/Assignment 1",
      name: "5191 - Ann B - essay (final).pdf",
    });
    expect(isR2Id(key)).toBe(true);
  });

  it("gives two uploads of the same name different keys", () => {
    expect(newFileKey("f", "a.pdf")).not.toBe(newFileKey("f", "a.pdf"));
  });

  it("does not take keys it did not make", () => {
    expect(parseFileKey("trash")).toBeNull();
    expect(parseFileKey("submissions/x/a.pdf")).toBeNull();
  });

  it("keeps Drive ids opening in Drive", () => {
    expect(isR2Id("1AbCdEf")).toBe(false);
    expect(fileUrl("1AbCdEf")).toContain("drive.google.com");
    expect(fileUrl("a/b c")).toBe("/api/files?id=a%2Fb%20c");
    expect(folderUrl("a/b")).toBeNull();
  });
});
