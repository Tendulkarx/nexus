import { describe, it, expect } from "vitest";

import { aiEndpointOrigin, aiEndpointProblem } from "./ai-endpoint.js";

describe("aiEndpointProblem", () => {
  it("accepts https endpoints and an empty (unset) endpoint", () => {
    expect(aiEndpointProblem("https://api.openai.com/v1/chat/completions")).toBeNull();
    expect(aiEndpointProblem("")).toBeNull();
  });

  it("accepts plain http only to this Mac", () => {
    for (const url of ["http://localhost:11434/v1/chat/completions", "http://127.0.0.1:1234/x", "http://[::1]:8080/"]) {
      expect(aiEndpointProblem(url)).toBeNull();
    }
    expect(aiEndpointProblem("http://192.168.1.5:11434/")).toMatch(/https/);
    expect(aiEndpointProblem("http://localhost.example.com/")).toMatch(/https/);
  });

  it("rejects other schemes, credentials in the URL and garbage", () => {
    expect(aiEndpointProblem("file:///etc/passwd")).toMatch(/https/);
    expect(aiEndpointProblem("https://user:pw@example.com/")).toMatch(/user name/);
    expect(aiEndpointProblem("not a url")).toMatch(/valid URL/);
  });
});

describe("aiEndpointOrigin", () => {
  it("returns the origin, or null for unset/invalid", () => {
    expect(aiEndpointOrigin("https://api.example.com/v1/chat")).toBe("https://api.example.com");
    expect(aiEndpointOrigin("")).toBeNull();
    expect(aiEndpointOrigin("nope")).toBeNull();
  });
});
