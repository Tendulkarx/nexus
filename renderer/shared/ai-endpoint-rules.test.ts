import { describe, it, expect } from "vitest";

import { aiEndpointProblem } from "./ai-endpoint-rules.js";

describe("aiEndpointProblem", () => {
  it("accepts https, http to localhost, and blank", () => {
    expect(aiEndpointProblem("https://api.example.com/v1/chat/completions")).toBeNull();
    expect(aiEndpointProblem("http://localhost:11434/v1/chat/completions")).toBeNull();
    expect(aiEndpointProblem("http://127.0.0.1:1234")).toBeNull();
    expect(aiEndpointProblem("")).toBeNull();
  });

  it("rejects plain http elsewhere, credentials in the URL, and garbage", () => {
    expect(aiEndpointProblem("http://api.example.com")).toMatch(/https/);
    expect(aiEndpointProblem("https://me:pw@api.example.com")).toMatch(/user name/);
    expect(aiEndpointProblem("not a url")).toMatch(/valid URL/);
  });
});
