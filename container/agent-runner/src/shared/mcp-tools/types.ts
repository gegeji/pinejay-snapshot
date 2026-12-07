import type { CallToolResult, JSONObject, JSONValue, Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';

export interface McpToolHandlerCtx {
  toolUseId?: string;
  signal?: AbortSignal;
}

export interface McpToolDefinition {
  tool: Tool;
  handler: (args: unknown, ctx?: McpToolHandlerCtx) => Promise<CallToolResult>;
  follows?: string;
}

export type ToolInput = z.ZodObject;

export interface ToolSpec<Input extends ToolInput> {
  name: string;
  description: string;
  input: Input;
  prepare?: (args: Record<string, unknown>) => Record<string, unknown>;
  follows?: string;
  handler: (input: z.output<Input>, ctx: McpToolHandlerCtx) => Promise<CallToolResult>;
}

export function toolInputSchema(input: ToolInput): Tool['inputSchema'] {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(input, {
    target: 'draft-2020-12',
    io: 'input',
    unrepresentable: 'throw',
    override: ({ jsonSchema }) => {
      if (jsonSchema.type === 'integer') {
        if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
        if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      }
      if (jsonSchema.const !== undefined) delete jsonSchema.type;
      const extra = jsonSchema.additionalProperties;
      const openExtra = typeof extra === 'object' && Object.keys(extra).length === 0;
      const keys = jsonSchema.propertyNames;
      if (openExtra && typeof keys === 'object' && Object.keys(keys).length === 1 && keys.type === 'string') {
        delete jsonSchema.propertyNames;
        delete jsonSchema.additionalProperties;
      } else if (openExtra) {
        jsonSchema.additionalProperties = true;
        if (isEmptyObject(jsonSchema.properties) && jsonSchema.required === undefined) delete jsonSchema.properties;
      }
      if (typeof jsonSchema.pattern === 'string') jsonSchema.pattern = unescapeSlashes(jsonSchema.pattern);
      if (isEmptyObject(jsonSchema.items)) delete jsonSchema.items;
      foldNullable(jsonSchema);
    },
  });
  return { ...jsonObject(schema), type: 'object' };
}

function foldNullable(jsonSchema: z.core.JSONSchema.BaseSchema): void {
  const members = jsonSchema.anyOf;
  if (!Array.isArray(members) || members.length !== 2) return;
  const [value, nothing] = members;
  if (typeof value !== 'object' || typeof nothing !== 'object') return;
  if (Object.keys(nothing).length !== 1 || nothing.type !== 'null' || typeof value.type !== 'string') return;
  delete jsonSchema.anyOf;
  Object.assign(jsonSchema, value, { type: [value.type, 'null'] });
}

function unescapeSlashes(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\' && i + 1 < pattern.length) {
      out += pattern[i + 1] === '/' ? '/' : pattern.slice(i, i + 2);
      i++;
    } else out += pattern[i];
  }
  return out;
}

function jsonValue(value: unknown, path: string): JSONValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((entry, index) => jsonValue(entry, `${path}[${index}]`));
  if (typeof value === 'object') return jsonObject(value, path);
  throw new Error(`Tool input schema is not plain JSON at ${path}`);
}

function jsonObject(value: object, path = 'inputSchema'): JSONObject {
  const out: JSONObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = jsonValue(entry, `${path}.${key}`);
  }
  return out;
}

export function describeInputIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

export function defineTool<Input extends ToolInput>(spec: ToolSpec<Input>): McpToolDefinition {
  return {
    tool: { name: spec.name, description: spec.description, inputSchema: toolInputSchema(spec.input) },
    ...(spec.follows ? { follows: spec.follows } : {}),
    async handler(args, ctx = {}) {
      const raw = isPlainObject(args)
        ? dropNullOptionals(spec.input, spec.prepare ? spec.prepare(args) : args)
        : (args ?? {});
      const parsed = spec.input.safeParse(raw);
      if (!parsed.success) {
        return err(`Invalid arguments for ${spec.name}: ${describeInputIssues(parsed.error.issues)}`);
      }
      return spec.handler(parsed.data, ctx);
    },
  };
}

function dropNullOptionals(input: ToolInput, args: Record<string, unknown>): Record<string, unknown> {
  const shape = input.shape;
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(args)) {
    const field = shape[key];
    if (value !== null || !field || field.safeParse(null).success || !field.safeParse(undefined).success) continue;
    out ??= { ...args };
    delete out[key];
  }
  return out ?? args;
}

function isEmptyObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).length === 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function ok(text: string): CallToolResult {
  return { content: [{ type: 'text' as const, text }] };
}

export function err(text: string): CallToolResult {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}
