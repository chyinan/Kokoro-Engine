import type { McpServerConfig } from "./kokoro-bridge";

// Accept a server map, a wrapped mcpServers map, or a single copied entry.
export function parseMcpJson(raw: string): McpServerConfig[] {
  let trimmed = raw.trim().replace(/,\s*$/, "");
  if (trimmed.startsWith('"')) {
    trimmed = `{${trimmed}}`;
  }

  const parsed = JSON.parse(trimmed);
  const servers = parsed.mcpServers || parsed;
  const configs: McpServerConfig[] = [];

  for (const [name, entry] of Object.entries(servers)) {
    const server = entry as {
      type?: string;
      transportType?: string;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      disabled?: boolean;
    };
    let type = server.type || server.transportType || "stdio";
    if (type === "stdio" && !server.command && server.url) {
      type = server.url.replace(/\/+$/, "").endsWith("/sse") ? "sse" : "streamable_http";
    }
    configs.push({
      name,
      type,
      command: server.command || "",
      args: server.args || [],
      env: server.env || {},
      url: server.url || undefined,
      enabled: server.disabled !== true,
    });
  }

  return configs;
}
