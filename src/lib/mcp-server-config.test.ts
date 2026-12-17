import { expect, it } from "vitest";
import { parseMcpJson } from "./mcp-server-config";

it("accepts a copied server entry with a trailing comma in both import paths", () => {
  const single = '"local": { "command": "node", "args": ["example.js"], "disabled": true }';
  const parsed = parseMcpJson(single + ",");
  expect(parsed).toEqual(parseMcpJson('{"mcpServers":{' + single + '}}'));
  expect(parsed).toMatchObject([{ name: "local", type: "stdio", args: ["example.js"], enabled: false }]);
});

it("keeps explicit transports and infers URL-only server types", () => {
  expect(parseMcpJson(JSON.stringify({
    events: { url: "https://example.test/sse/" },
    http: { url: "https://example.test/mcp" },
    explicit: { transportType: "sse", url: "https://example.test/events" },
  })).map(server => server.type)).toEqual(["sse", "streamable_http", "sse"]);
  expect(() => parseMcpJson("{")).toThrow();
});
