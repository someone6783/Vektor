import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { describeError, errorMessage } from "./errors";

describe("describeError", () => {
  it("keeps plain messages unchanged", () => {
    expect(describeError(new Error("Docker is not running"))).toEqual({
      message: "Docker is not running",
    });
    expect(describeError("Connect Codex first.")).toEqual({ message: "Connect Codex first." });
  });

  it("explains network failures and keeps the original text as detail", () => {
    const readable = describeError(new TypeError("Failed to fetch"));
    expect(readable.message).toMatch(/Can't reach the Vektor service/);
    expect(readable.detail).toBe("Failed to fetch");
  });

  it("removes error-class prefixes from stringified errors", () => {
    expect(errorMessage("TypeError: Backend offline")).toBe("Backend offline");
    expect(errorMessage("Error: Something broke")).toBe("Something broke");
  });

  it("replaces generic status fallbacks with a plain-language message", () => {
    const readable = describeError(new ApiError(503, "request_failed", "Request failed (503)."));
    expect(readable.message).toMatch(/temporarily unavailable/);
    expect(readable.detail).toBe("Request failed (503).");
  });

  it("pulls the human message out of an embedded JSON body", () => {
    const readable = describeError(
      'OpenRouter request failed (401): {"error":{"message":"No auth credentials found","code":401}}',
    );
    expect(readable.message).toBe("OpenRouter request failed (401): No auth credentials found.");
    expect(readable.detail).toContain('"code": 401');
  });

  it("moves stack traces and extra output lines into the detail", () => {
    const readable = describeError(
      new Error("Codex exited with code 1\n    at spawn (node:child_process:1:1)"),
    );
    expect(readable.message).toBe("Codex exited with code 1");
    expect(readable.detail).toContain("node:child_process");
  });

  it("explains unexpected response shapes", () => {
    const zod = Object.assign(new Error('[{"code":"invalid_type","path":["id"]}]'), {
      name: "ZodError",
    });
    expect(errorMessage(zod)).toMatch(/response this app didn't expect/);
  });

  it("falls back when there is nothing to show", () => {
    expect(errorMessage(null, "Nothing loaded.")).toBe("Nothing loaded.");
    expect(errorMessage(new Error(""))).toBe("Something went wrong.");
    expect(errorMessage(new TypeError())).toBe("Something went wrong.");
  });

  it("shortens very long single-line messages", () => {
    const long = `${"word ".repeat(120)}end`;
    const readable = describeError(long);
    expect(readable.message.length).toBeLessThanOrEqual(281);
    expect(readable.detail).toBe(long);
  });
});
