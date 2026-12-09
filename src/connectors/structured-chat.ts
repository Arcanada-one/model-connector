import { BadRequestException } from '@nestjs/common';
import type {
  ConnectorCapabilities,
  ConnectorRequest,
  ConnectorToolCall,
  ContentBlock,
} from './interfaces/connector.interface';

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentBlock[] | null;
  tool_calls?: ConnectorToolCall[];
  tool_call_id?: string;
}

export interface EncodedStructuredChatPayload {
  messages: OpenAiChatMessage[];
  tools?: OpenAiToolDefinition[];
  tool_choice?: unknown;
}

const VALID_ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const VALID_STRING_TOOL_CHOICES = new Set(['none', 'auto', 'required']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasOwnDefined(obj: Record<string, unknown> | undefined, key: string): boolean {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function failValidation(reason: string, message: string, details?: Record<string, unknown>): never {
  throw new BadRequestException({
    error: 'invalid_structured_chat',
    reason,
    message,
    ...(details ? { details } : {}),
  });
}

function failCapability(
  connectorName: string,
  capability: 'supportsStructuredMessages' | 'supportsTools',
  message: string,
): never {
  throw new BadRequestException({
    error: 'unsupported_capability',
    connector: connectorName,
    capability,
    message,
  });
}

function normalizeTools(rawTools: unknown): {
  tools: OpenAiToolDefinition[];
  declaredNames: Set<string>;
} {
  if (!Array.isArray(rawTools)) {
    failValidation('invalid_tools', 'extra.tools must be an array of tool definitions');
  }
  const tools: OpenAiToolDefinition[] = [];
  const declaredNames = new Set<string>();

  for (let i = 0; i < rawTools.length; i += 1) {
    const raw = rawTools[i];
    if (!isPlainObject(raw)) {
      failValidation('invalid_tool_object', `extra.tools[${i}] must be a plain object`, {
        index: i,
      });
    }

    let name: string;
    let description: string | undefined;
    let parameters: Record<string, unknown> | undefined;

    if (raw.type === 'function' && isPlainObject(raw.function)) {
      const fn = raw.function;
      if (!isNonEmptyString(fn.name)) {
        failValidation(
          'invalid_tool_name',
          `extra.tools[${i}].function.name must be a non-empty string`,
          { index: i },
        );
      }
      name = fn.name.trim();
      if (fn.description !== undefined) {
        if (typeof fn.description !== 'string') {
          failValidation(
            'invalid_tool_description',
            `extra.tools[${i}].function.description must be a string`,
            { index: i },
          );
        }
        description = fn.description;
      }
      if (fn.parameters !== undefined) {
        if (!isPlainObject(fn.parameters)) {
          failValidation(
            'invalid_tool_parameters',
            `extra.tools[${i}].function.parameters must be a plain object`,
            { index: i },
          );
        }
        parameters = fn.parameters;
      }
    } else if (isNonEmptyString(raw.name)) {
      // Bot-Arcana LlmToolDefinition shape: { name, description?, input_schema? }
      name = raw.name.trim();
      if (raw.description !== undefined) {
        if (typeof raw.description !== 'string') {
          failValidation(
            'invalid_tool_description',
            `extra.tools[${i}].description must be a string`,
            { index: i },
          );
        }
        description = raw.description;
      }
      const rawSchema = raw.parameters !== undefined ? raw.parameters : raw.input_schema;
      if (rawSchema !== undefined) {
        if (!isPlainObject(rawSchema)) {
          failValidation(
            'invalid_tool_parameters',
            `extra.tools[${i}].input_schema must be a plain object`,
            { index: i },
          );
        }
        parameters = rawSchema;
      }
    } else {
      failValidation(
        'invalid_tool_definition',
        `extra.tools[${i}] must be an OpenAI function tool or { name, description?, input_schema? }`,
        { index: i },
      );
    }

    if (declaredNames.has(name)) {
      failValidation('duplicate_tool_name', `Duplicate tool name '${name}' in extra.tools`, {
        index: i,
        name,
      });
    }
    declaredNames.add(name);

    tools.push({
      type: 'function',
      function: {
        name,
        ...(description !== undefined ? { description } : {}),
        ...(parameters !== undefined ? { parameters } : {}),
      },
    });
  }

  return { tools, declaredNames };
}

function normalizeToolChoice(rawToolChoice: unknown, declaredNames?: Set<string>): unknown {
  if (typeof rawToolChoice === 'string') {
    if (!VALID_STRING_TOOL_CHOICES.has(rawToolChoice)) {
      failValidation(
        'invalid_tool_choice',
        `extra.tool_choice string must be one of 'none', 'auto', 'required'`,
      );
    }
    return rawToolChoice;
  }
  if (
    isPlainObject(rawToolChoice) &&
    rawToolChoice.type === 'function' &&
    isPlainObject(rawToolChoice.function) &&
    isNonEmptyString(rawToolChoice.function.name)
  ) {
    const name = rawToolChoice.function.name.trim();
    if (declaredNames && !declaredNames.has(name)) {
      failValidation(
        'undefined_tool_choice',
        `extra.tool_choice references undeclared tool '${name}'`,
        { name },
      );
    }
    return { type: 'function', function: { name } };
  }
  failValidation(
    'invalid_tool_choice',
    "extra.tool_choice must be 'none' | 'auto' | 'required' or { type: 'function', function: { name } }",
  );
}

function normalizeToolCallEntry(
  rawCall: unknown,
  msgIndex: number,
  callIndex: number,
  declaredNames?: Set<string>,
): ConnectorToolCall {
  if (!isPlainObject(rawCall)) {
    failValidation(
      'invalid_tool_call',
      `extra.messages[${msgIndex}].tool_calls[${callIndex}] must be a plain object`,
      { index: msgIndex, tool_call_index: callIndex },
    );
  }

  if (!isNonEmptyString(rawCall.id)) {
    failValidation(
      'missing_tool_call_id',
      `extra.messages[${msgIndex}].tool_calls[${callIndex}].id must be a non-empty string`,
      { index: msgIndex, tool_call_index: callIndex },
    );
  }
  const id = rawCall.id.trim();

  let rawName: unknown;
  let rawArgs: unknown;

  if (rawCall.type === 'function' && isPlainObject(rawCall.function)) {
    rawName = rawCall.function.name;
    rawArgs = rawCall.function.arguments;
  } else {
    rawName = rawCall.name;
    rawArgs = rawCall.arguments;
  }

  if (!isNonEmptyString(rawName)) {
    failValidation(
      'invalid_tool_call_name',
      `extra.messages[${msgIndex}].tool_calls[${callIndex}] requires a non-empty function name`,
      { index: msgIndex, tool_call_index: callIndex },
    );
  }
  const name = rawName.trim();

  if (declaredNames && !declaredNames.has(name)) {
    failValidation(
      'undefined_tool',
      `extra.messages[${msgIndex}].tool_calls[${callIndex}] references undeclared tool '${name}'`,
      { index: msgIndex, tool_call_index: callIndex, name },
    );
  }

  let serializedArguments: string;
  if (typeof rawArgs === 'string') {
    try {
      JSON.parse(rawArgs);
    } catch {
      failValidation(
        'malformed_tool_arguments',
        `extra.messages[${msgIndex}].tool_calls[${callIndex}] arguments string must be valid JSON`,
        { index: msgIndex, tool_call_index: callIndex },
      );
    }
    serializedArguments = rawArgs;
  } else if (isPlainObject(rawArgs)) {
    serializedArguments = JSON.stringify(rawArgs);
  } else {
    failValidation(
      'malformed_tool_arguments',
      `extra.messages[${msgIndex}].tool_calls[${callIndex}] arguments must be a valid JSON string or plain object`,
      { index: msgIndex, tool_call_index: callIndex },
    );
  }

  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: serializedArguments,
    },
  };
}

function normalizeMessages(
  rawMessages: unknown,
  options: { allowContentBlocks: boolean; declaredNames?: Set<string> },
): { messages: OpenAiChatMessage[]; usesTools: boolean } {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    failValidation('invalid_messages', 'extra.messages must be a non-empty array');
  }

  const messages: OpenAiChatMessage[] = [];
  const seenToolCallIds = new Set<string>();
  const pendingToolCallIds = new Set<string>();
  let usesTools = false;

  for (let i = 0; i < rawMessages.length; i += 1) {
    const rawMsg = rawMessages[i];
    if (!isPlainObject(rawMsg)) {
      failValidation('invalid_message_object', `extra.messages[${i}] must be a plain object`, {
        index: i,
      });
    }

    const role = rawMsg.role;
    if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
      failValidation(
        'invalid_role',
        `extra.messages[${i}].role must be one of system, user, assistant, tool`,
        { index: i },
      );
    }

    if (pendingToolCallIds.size > 0 && role !== 'tool') {
      failValidation(
        'premature_continuation',
        `extra.messages[${i}] (${role}) arrived while tool_call_id(s) remain unresolved: ${Array.from(pendingToolCallIds).join(', ')}`,
        { index: i, pending_tool_call_ids: Array.from(pendingToolCallIds) },
      );
    }

    const rawContent = rawMsg.content;
    const rawToolCalls = rawMsg.tool_calls;
    const rawToolCallId = rawMsg.tool_call_id;

    if (role === 'assistant') {
      if (rawToolCallId !== undefined) {
        failValidation(
          'unexpected_tool_call_id',
          `extra.messages[${i}] (assistant) must not contain tool_call_id`,
          { index: i },
        );
      }
      let encodedCalls: ConnectorToolCall[] | undefined;
      if (rawToolCalls !== undefined) {
        if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) {
          failValidation(
            'invalid_tool_calls',
            `extra.messages[${i}].tool_calls must be a non-empty array when provided`,
            { index: i },
          );
        }
        usesTools = true;
        encodedCalls = [];
        for (let j = 0; j < rawToolCalls.length; j += 1) {
          const call = normalizeToolCallEntry(rawToolCalls[j], i, j, options.declaredNames);
          if (seenToolCallIds.has(call.id)) {
            failValidation(
              'duplicate_tool_call_id',
              `Duplicate tool_call.id '${call.id}' in extra.messages[${i}]`,
              { index: i, tool_call_index: j, id: call.id },
            );
          }
          seenToolCallIds.add(call.id);
          pendingToolCallIds.add(call.id);
          encodedCalls.push(call);
        }
      }

      let content: string | null;
      if (rawContent === undefined || rawContent === null) {
        content = encodedCalls ? null : '';
      } else if (typeof rawContent === 'string') {
        content = rawContent;
      } else {
        failValidation(
          'invalid_content',
          `extra.messages[${i}] (assistant) content must be a string or null`,
          { index: i },
        );
      }

      messages.push({
        role: 'assistant',
        content,
        ...(encodedCalls ? { tool_calls: encodedCalls } : {}),
      });
    } else if (role === 'tool') {
      usesTools = true;
      if (rawToolCalls !== undefined) {
        failValidation(
          'unexpected_tool_calls',
          `extra.messages[${i}] (tool) must not contain tool_calls`,
          { index: i },
        );
      }
      if (!isNonEmptyString(rawToolCallId)) {
        failValidation(
          'missing_tool_result_id',
          `extra.messages[${i}] (tool) requires a non-empty string tool_call_id`,
          { index: i },
        );
      }
      const toolCallId = rawToolCallId.trim();
      if (!seenToolCallIds.has(toolCallId)) {
        failValidation(
          'orphan_tool_result',
          `extra.messages[${i}] (tool) tool_call_id '${toolCallId}' does not match any preceding assistant tool call`,
          { index: i, tool_call_id: toolCallId },
        );
      }
      if (!pendingToolCallIds.has(toolCallId)) {
        failValidation(
          'duplicate_tool_result',
          `extra.messages[${i}] (tool) duplicate result for tool_call_id '${toolCallId}'`,
          { index: i, tool_call_id: toolCallId },
        );
      }
      pendingToolCallIds.delete(toolCallId);

      if (rawContent !== undefined && typeof rawContent !== 'string') {
        failValidation('invalid_content', `extra.messages[${i}] (tool) content must be a string`, {
          index: i,
        });
      }
      messages.push({
        role: 'tool',
        tool_call_id: toolCallId,
        content: rawContent ?? '',
      });
    } else {
      // system | user
      if (rawToolCalls !== undefined) {
        failValidation(
          'unexpected_tool_calls',
          `extra.messages[${i}] (${role}) must not contain tool_calls`,
          { index: i },
        );
      }
      if (rawToolCallId !== undefined) {
        failValidation(
          'unexpected_tool_call_id',
          `extra.messages[${i}] (${role}) must not contain tool_call_id`,
          { index: i },
        );
      }
      if (typeof rawContent === 'string') {
        messages.push({ role: role as 'system' | 'user', content: rawContent });
      } else if (role === 'user' && options.allowContentBlocks && Array.isArray(rawContent)) {
        messages.push({ role: 'user', content: rawContent as ContentBlock[] });
      } else {
        failValidation(
          'invalid_content',
          `extra.messages[${i}] (${role}) content must be a string`,
          { index: i },
        );
      }
    }
  }

  if (pendingToolCallIds.size > 0) {
    failValidation(
      'unresolved_tool_calls',
      `extra.messages ends with unresolved tool_call_id(s): ${Array.from(pendingToolCallIds).join(', ')}`,
      { pending_tool_call_ids: Array.from(pendingToolCallIds) },
    );
  }

  return { messages, usesTools };
}

/**
 * C276/C303 fail-closed pre-egress gate in ConnectorsService.
 * Rejects with HTTP 400 (BadRequestException) before any auth, policy lookup,
 * billing reservation, or upstream provider call whenever:
 * - `extra.messages` is supplied to a connector without `supportsStructuredMessages: true`
 * - `extra.tools` / `extra.tool_choice` / tool messages are supplied to a connector
 *   without `supportsStructuredMessages: true` AND `supportsTools: true`
 * - the structured messages/tools payload violates tool-call protocol invariants.
 */
export function assertStructuredChatRequest(
  connectorName: string,
  capabilities: ConnectorCapabilities,
  request: ConnectorRequest,
): void {
  const extra = request.extra;
  const hasMessages = hasOwnDefined(extra, 'messages');
  const hasTools = hasOwnDefined(extra, 'tools');
  const hasToolChoice = hasOwnDefined(extra, 'tool_choice');

  if (!hasMessages && !hasTools && !hasToolChoice) {
    return;
  }

  const supportsStructuredMessages = capabilities.supportsStructuredMessages === true;
  const supportsTools = capabilities.supportsTools === true;

  if (hasMessages && !supportsStructuredMessages) {
    failCapability(
      connectorName,
      'supportsStructuredMessages',
      `Connector '${connectorName}' does not support structured extra.messages (supportsStructuredMessages=false).`,
    );
  }

  if ((hasTools || hasToolChoice) && !supportsStructuredMessages) {
    failCapability(
      connectorName,
      'supportsStructuredMessages',
      `Connector '${connectorName}' does not have a proven structured message/tool encoder (supportsStructuredMessages=false).`,
    );
  }

  if ((hasTools || hasToolChoice) && !supportsTools) {
    failCapability(
      connectorName,
      'supportsTools',
      `Connector '${connectorName}' does not support extra.tools / extra.tool_choice (supportsTools=false).`,
    );
  }

  const declaredNames = hasTools ? normalizeTools(extra!.tools).declaredNames : undefined;
  if (hasToolChoice) {
    normalizeToolChoice(extra!.tool_choice, declaredNames);
  }
  if (hasMessages) {
    const { usesTools } = normalizeMessages(extra!.messages, {
      allowContentBlocks: true,
      declaredNames,
    });
    if (usesTools && !supportsTools) {
      failCapability(
        connectorName,
        'supportsTools',
        `Connector '${connectorName}' does not support tool messages or tool_calls (supportsTools=false).`,
      );
    }
  }
}

/**
 * Encode request messages, tools, and tool_choice for OpenAI-compatible
 * `/chat/completions` connectors (DeepSeek, OpenRouter).
 * Preserves legacy `[systemPrompt?, user(prompt)]` behavior verbatim when
 * `extra.messages` is not supplied.
 */
export function encodeStructuredChatPayload(
  request: ConnectorRequest,
  options: { allowContentBlocks: boolean },
): EncodedStructuredChatPayload {
  const extra = request.extra;
  const hasMessages = hasOwnDefined(extra, 'messages');
  const hasTools = hasOwnDefined(extra, 'tools');
  const hasToolChoice = hasOwnDefined(extra, 'tool_choice');

  let tools: OpenAiToolDefinition[] | undefined;
  let declaredNames: Set<string> | undefined;
  if (hasTools) {
    const normalized = normalizeTools(extra!.tools);
    tools = normalized.tools;
    declaredNames = normalized.declaredNames;
  }

  const tool_choice = hasToolChoice
    ? normalizeToolChoice(extra!.tool_choice, declaredNames)
    : undefined;

  let messages: OpenAiChatMessage[];
  if (hasMessages) {
    const normalized = normalizeMessages(extra!.messages, {
      allowContentBlocks: options.allowContentBlocks,
      declaredNames,
    });
    messages = normalized.messages;
    if (request.systemPrompt && !messages.some((m) => m.role === 'system')) {
      messages = [{ role: 'system', content: request.systemPrompt }, ...messages];
    }
  } else {
    if (!options.allowContentBlocks && typeof request.prompt !== 'string') {
      throw new Error('connector requires string prompt');
    }
    messages = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    messages.push({ role: 'user', content: request.prompt });
  }

  return {
    messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(tool_choice !== undefined ? { tool_choice } : {}),
  };
}

/**
 * Dedicated typed error thrown when an upstream provider supplies a malformed
 * `tool_calls` payload. Messages are fixed and safe (never echo raw payloads).
 */
export class ToolCallProtocolError extends Error {
  constructor(message = 'Malformed upstream tool_calls protocol payload') {
    super(message);
    this.name = 'ToolCallProtocolError';
  }
}

/**
 * Decode OpenAI-compatible `choices[0].message.tool_calls` into normalized
 * `ConnectorToolCall[]`.
 *
 * Returns `undefined` when absent (`undefined`/`null`) or empty (`[]`) so
 * legacy non-tool responses keep their exact shape.
 *
 * Validates the ENTIRE supplied `tool_calls` array before returning anything:
 * array/entry shape, `type === 'function'`, non-empty unique `id`, non-empty
 * `function.name`, and JSON-parseable string `function.arguments` (preserving
 * the original validated arguments string verbatim). Throws
 * `ToolCallProtocolError` on any violation — never silently drops entries or
 * returns a partial executable list.
 */
export function decodeOpenAiToolCalls(rawToolCalls: unknown): ConnectorToolCall[] | undefined {
  if (rawToolCalls === undefined || rawToolCalls === null) {
    return undefined;
  }
  if (!Array.isArray(rawToolCalls)) {
    throw new ToolCallProtocolError('Upstream tool_calls must be an array');
  }
  if (rawToolCalls.length === 0) {
    return undefined;
  }

  const decoded: ConnectorToolCall[] = [];
  const seenIds = new Set<string>();

  for (const entry of rawToolCalls) {
    if (!isPlainObject(entry)) {
      throw new ToolCallProtocolError('Upstream tool_calls entry must be a plain object');
    }
    if (entry.type !== 'function') {
      throw new ToolCallProtocolError('Upstream tool_calls entry must have type "function"');
    }
    if (!isNonEmptyString(entry.id)) {
      throw new ToolCallProtocolError('Upstream tool_calls entry must have a non-empty string id');
    }
    const normalizedId = entry.id.trim();
    if (seenIds.has(normalizedId)) {
      throw new ToolCallProtocolError('Upstream tool_calls contains duplicate tool call id');
    }
    seenIds.add(normalizedId);

    if (!isPlainObject(entry.function) || !isNonEmptyString(entry.function.name)) {
      throw new ToolCallProtocolError(
        'Upstream tool_calls entry must include a function object with a non-empty string name',
      );
    }

    const rawArgs = entry.function.arguments;
    if (typeof rawArgs !== 'string') {
      throw new ToolCallProtocolError(
        'Upstream tool_calls entry function.arguments must be a JSON string',
      );
    }
    try {
      JSON.parse(rawArgs);
    } catch {
      throw new ToolCallProtocolError(
        'Upstream tool_calls entry function.arguments must be valid JSON',
      );
    }

    decoded.push({
      id: entry.id,
      type: 'function',
      function: {
        name: entry.function.name,
        arguments: rawArgs,
      },
    });
  }

  return decoded;
}
