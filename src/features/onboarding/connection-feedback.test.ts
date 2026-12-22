import { expect, it } from "vitest";
import { providerErrorText, connectionHint, uniqueModels, validEndpoint } from "./connection-feedback";

it.each([
    ["401 Unauthorized", "auth"], ["403", "denied"], ["404", "model"],
    ["429 insufficient_quota", "quota"], ["429", "rate"], ["503", "server"],
    ["connection refused", "offline"], ["request timed out", "timeout"],
])("classifies %s without including raw text", (input, expected) => {
    expect(connectionHint({ message: input + " sensitive" })).toBe(expected);
    expect(connectionHint(new Error(input))).toBe(expected);
});

it("keeps custom local addresses and model ordering", () => {
    expect(validEndpoint("http://[::1]:11434")).toBe(true);
    expect(validEndpoint("https://example.org/proxy/v1/")).toBe(true);
    expect(validEndpoint("https:/")).toBe(false);
    expect(validEndpoint("https://user:pass@example.org")).toBe(false);
    expect(uniqueModels([" beta ", "alpha", "beta", " "])).toEqual(["beta", "alpha"]);
});

it("keeps the response body out of a chat authentication failure", () => {
    const translate = (key: string) => key;
    expect(providerErrorText('OpenAI-compatible API error 401 Unauthorized: {"error":"private"}', translate)).toBe("connectionHelp.auth");
    expect(providerErrorText("cancelled", translate)).toBe("cancelled");
});
