export interface McpToolCallArtifact {
  type: 'mcp_tool_call';
  target: string;
  detail: string;
}

export interface McpCallBaseline {
  record(tool: string): void;
  collect(): string[];
  toArtifacts(): McpToolCallArtifact[];
}

export function makeMcpCallBaseline(): McpCallBaseline {
  const tools: string[] = [];

  return {
    record(tool) {
      tools.push(tool);
    },
    collect() {
      return tools.slice();
    },
    toArtifacts() {
      const counts = new Map<string, number>();
      for (const tool of tools) {
        counts.set(tool, (counts.get(tool) ?? 0) + 1);
      }
      const artifacts: McpToolCallArtifact[] = [];
      for (const [tool, count] of counts.entries()) {
        artifacts.push({
          type: 'mcp_tool_call',
          target: tool,
          detail: `${count} call${count === 1 ? '' : 's'}`,
        });
      }
      return artifacts;
    },
  };
}
