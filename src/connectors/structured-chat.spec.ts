import { BadRequestException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepSeekConnector } from './deepseek/deepseek.connector';
import { OpenRouterConnector } from './openrouter/openrouter.connector';
import { ConnectorsService } from './connectors.service';
import type {
  ConnectorCapabilities,
  ConnectorRequest,
  ConnectorResponse,
  IConnector,
} from './interfaces/connector.interface';

function createFakeConnector(
  name: string,
  capabilities: Partial<ConnectorCapabilities>,
  executeSpy = vi.fn(),
): IConnector {
  return {
    name,
    type: 'api',
    execute: executeSpy,
    getStatus: vi.fn().mockResolvedValue({
      name,
      healthy: true,
      activeJobs: 0,
      queuedJobs: 0,
      rateLimitStatus: 'ok',
    }),
    getCapabilities: () => ({
      name,
      type: 'api',
      models: ['fake-model'],
      supportsStreaming: false,
      supportsJsonSchema: false,
      supportsTools: false,
      maxTimeout: 30_000,
      ...capabilities,
    }),
    resetCircuitBreaker: () => [],
  };
}

function createServiceWithMocks(policySpy = vi.fn().mockResolvedValue(null)) {
  const prisma = {
    request: { create: vi.fn().mockResolvedValue({}) },
  } as never;
  const queue = {} as never;
  const metrics = {
    record: vi.fn(),
  } as never;
  const outputGuard = {
    apply: vi.fn((_req: unknown, res: ConnectorResponse) => res),
  } as never;
  const policyService = {
    getPolicyForKey: policySpy,
    isProviderAllowed: () => true,
    isModelAllowed: () => ({ allowed: true }),
    getTier: async () => undefined,
    resolveProviderKeyEnv: () => null,
    invalidateKey: () => undefined,
  };
  return new ConnectorsService(
    queue,
    prisma,
    metrics,
    outputGuard,
    undefined,
    undefined,
    undefined,
    undefined,
    policyService,
  );
}

describe('Structured chat transport (C276 / C303 Slice A)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.DEEPSEEK_API_KEY = 'deepseek_fake_key';
    process.env.OPENROUTER_API_KEY = 'openrouter_fake_key';
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
  });

  function mockSupplierJson(body: unknown) {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }

  describe('DeepSeekConnector structured messages & tools round-trip', () => {
    it('encodes multi-turn extra.messages + extra.tools + extra.tool_choice verbatim and decodes response tool_calls', async () => {
      const connector = new DeepSeekConnector();
      expect(connector.getCapabilities()).toMatchObject({
        supportsStructuredMessages: true,
        supportsTools: true,
      });

      mockSupplierJson({
        model: 'deepseek-flash',
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Checking the forecast next.',
              reasoning_content: 'Need weather for Helsinki.',
              tool_calls: [
                {
                  id: 'call_2',
                  type: 'function',
                  function: {
                    name: 'get_weather',
                    arguments: '{"city":"Helsinki","unit":"c"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: 45,
          completion_tokens: 18,
          total_tokens: 63,
          prompt_cache_hit_tokens: 10,
          prompt_cache_miss_tokens: 35,
        },
      });

      const request: ConnectorRequest = {
        prompt: 'fallback prompt unused when extra.messages is present',
        model: 'deepseek-flash',
        extra: {
          messages: [
            { role: 'system', content: 'You are a helpful weather assistant.' },
            { role: 'user', content: 'What is the weather in Tallinn?' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  name: 'get_weather',
                  arguments: { city: 'Tallinn', unit: 'c' },
                },
              ],
            },
            {
              role: 'tool',
              tool_call_id: 'call_1',
              content: '{"temp_c":5}',
            },
            { role: 'user', content: 'And Helsinki?' },
          ],
          tools: [
            {
              name: 'get_weather',
              description: 'Look up current weather by city',
              input_schema: {
                type: 'object',
                properties: {
                  city: { type: 'string' },
                  unit: { type: 'string', enum: ['c', 'f'] },
                },
                required: ['city'],
              },
            },
          ],
          tool_choice: 'auto',
        },
      };

      const res = await connector.execute(request);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      expect(sentBody.messages).toEqual([
        { role: 'system', content: 'You are a helpful weather assistant.' },
        { role: 'user', content: 'What is the weather in Tallinn?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'get_weather',
                arguments: '{"city":"Tallinn","unit":"c"}',
              },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: '{"temp_c":5}',
        },
        { role: 'user', content: 'And Helsinki?' },
      ]);
      expect(sentBody.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Look up current weather by city',
            parameters: {
              type: 'object',
              properties: {
                city: { type: 'string' },
                unit: { type: 'string', enum: ['c', 'f'] },
              },
              required: ['city'],
            },
          },
        },
      ]);
      expect(sentBody.tool_choice).toBe('auto');

      expect(res.status).toBe('success');
      expect(res.result).toBe('Checking the forecast next.');
      expect(res.tool_calls).toEqual([
        {
          id: 'call_2',
          type: 'function',
          function: {
            name: 'get_weather',
            arguments: '{"city":"Helsinki","unit":"c"}',
          },
        },
      ]);
      expect(res.structured).toEqual({
        reasoning_content: 'Need weather for Helsinki.',
        usage: { prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 35 },
      });
    });

    it('preserves legacy systemPrompt + prompt path unchanged when extra.messages is omitted', async () => {
      const connector = new DeepSeekConnector();
      mockSupplierJson({
        model: 'deepseek-flash',
        choices: [{ message: { role: 'assistant', content: 'Legacy reply.' } }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      });

      const res = await connector.execute({
        systemPrompt: 'Be concise.',
        prompt: 'Hi',
        model: 'deepseek-flash',
      });

      const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      expect(sentBody.messages).toEqual([
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Hi' },
      ]);
      expect(sentBody.tools).toBeUndefined();
      expect(sentBody.tool_choice).toBeUndefined();
      expect(res.result).toBe('Legacy reply.');
      expect(res.tool_calls).toBeUndefined();
    });
  });

  describe('OpenRouterConnector structured messages & tools round-trip', () => {
    it('encodes multi-turn extra.messages + extra.tools + extra.tool_choice verbatim and decodes response tool_calls', async () => {
      const connector = new OpenRouterConnector();
      expect(connector.getCapabilities()).toMatchObject({
        supportsStructuredMessages: true,
        supportsTools: true,
      });

      mockSupplierJson({
        id: 'gen-tools-1',
        model: 'openai/gpt-4o-mini',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_or_2',
                  type: 'function',
                  function: {
                    name: 'lookup_ticket',
                    arguments: '{"id":"INC-42"}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 15,
          total_tokens: 65,
        },
      });

      const request: ConnectorRequest = {
        prompt: 'ignored when extra.messages provided',
        model: 'openai/gpt-4o-mini',
        extra: {
          messages: [
            { role: 'system', content: 'Ops assistant.' },
            { role: 'user', content: 'Check INC-41 and INC-42' },
            {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call_or_1',
                  type: 'function',
                  function: {
                    name: 'lookup_ticket',
                    arguments: '{"id":"INC-41"}',
                  },
                },
              ],
            },
            {
              role: 'tool',
              tool_call_id: 'call_or_1',
              content: '{"status":"closed"}',
            },
            { role: 'user', content: 'Now check INC-42' },
          ],
          tools: [
            {
              type: 'function',
              function: {
                name: 'lookup_ticket',
                description: 'Fetch ticket status',
                parameters: {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                },
              },
            },
          ],
          tool_choice: { type: 'function', function: { name: 'lookup_ticket' } },
        },
      };

      const res = await connector.execute(request);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      expect(sentBody.messages).toEqual([
        { role: 'system', content: 'Ops assistant.' },
        { role: 'user', content: 'Check INC-41 and INC-42' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_or_1',
              type: 'function',
              function: {
                name: 'lookup_ticket',
                arguments: '{"id":"INC-41"}',
              },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_or_1',
          content: '{"status":"closed"}',
        },
        { role: 'user', content: 'Now check INC-42' },
      ]);
      expect(sentBody.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'lookup_ticket',
            description: 'Fetch ticket status',
            parameters: {
              type: 'object',
              properties: { id: { type: 'string' } },
              required: ['id'],
            },
          },
        },
      ]);
      expect(sentBody.tool_choice).toEqual({
        type: 'function',
        function: { name: 'lookup_ticket' },
      });

      expect(res.status).toBe('success');
      expect(res.result).toBe('');
      expect(res.tool_calls).toEqual([
        {
          id: 'call_or_2',
          type: 'function',
          function: {
            name: 'lookup_ticket',
            arguments: '{"id":"INC-42"}',
          },
        },
      ]);
    });

    it('preserves legacy systemPrompt + prompt path unchanged when extra.messages is omitted', async () => {
      const connector = new OpenRouterConnector();
      mockSupplierJson({
        id: 'gen-legacy-1',
        model: 'openai/gpt-4o-mini',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Plain text reply.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      });

      const res = await connector.execute({
        systemPrompt: 'System instructions',
        prompt: 'Hello world',
        model: 'openai/gpt-4o-mini',
      });

      const sentBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      expect(sentBody.messages).toEqual([
        { role: 'system', content: 'System instructions' },
        { role: 'user', content: 'Hello world' },
      ]);
      expect(sentBody.tools).toBeUndefined();
      expect(sentBody.tool_choice).toBeUndefined();
      expect(res.result).toBe('Plain text reply.');
      expect(res.tool_calls).toBeUndefined();
    });
  });

  describe('ConnectorsService fail-closed capability & protocol gates', () => {
    it('rejects extra.messages with HTTP 400 when connector lacks supportsStructuredMessages, before policy/auth/egress', async () => {
      const policySpy = vi.fn().mockResolvedValue(null);
      const executeSpy = vi.fn();
      const service = createServiceWithMocks(policySpy);
      service.register(
        createFakeConnector(
          'legacy-chat',
          { supportsStructuredMessages: false, supportsTools: false },
          executeSpy,
        ),
      );

      await expect(
        service.execute(
          'legacy-chat',
          {
            prompt: 'fallback',
            extra: {
              messages: [{ role: 'user', content: 'turn 1' }],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(policySpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects extra.tools with HTTP 400 when connector has supportsTools=false (even if supportsStructuredMessages=true)', async () => {
      const policySpy = vi.fn().mockResolvedValue(null);
      const executeSpy = vi.fn();
      const service = createServiceWithMocks(policySpy);
      service.register(
        createFakeConnector(
          'text-only-structured',
          { supportsStructuredMessages: true, supportsTools: false },
          executeSpy,
        ),
      );

      await expect(
        service.execute(
          'text-only-structured',
          {
            prompt: 'hi',
            extra: {
              tools: [{ name: 'ping', input_schema: { type: 'object' } }],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(policySpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects extra.tools and extra.tool_choice with HTTP 400 when connector has supportsTools=true but lacks supportsStructuredMessages', async () => {
      const policySpy = vi.fn().mockResolvedValue(null);
      const executeSpy = vi.fn();
      const service = createServiceWithMocks(policySpy);
      service.register(
        createFakeConnector('unproven-tools-adapter', { supportsTools: true }, executeSpy),
      );

      await expect(
        service.execute(
          'unproven-tools-adapter',
          {
            prompt: 'hi',
            extra: {
              tools: [{ name: 'ping', input_schema: { type: 'object' } }],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.execute(
          'unproven-tools-adapter',
          {
            prompt: 'hi',
            extra: { tool_choice: 'auto' },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(policySpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects tool protocol violations (duplicate result, premature continuation, unresolved call, undefined tool, malformed arguments) with zero supplier sends', async () => {
      const policySpy = vi.fn().mockResolvedValue(null);
      const service = createServiceWithMocks(policySpy);
      service.register(new DeepSeekConnector());

      const declaredTools = [{ name: 'get_weather', input_schema: { type: 'object' } }];

      // 1. Duplicate tool result
      await expect(
        service.execute(
          'deepseek',
          {
            prompt: 'p',
            extra: {
              tools: declaredTools,
              messages: [
                { role: 'user', content: 'hi' },
                {
                  role: 'assistant',
                  tool_calls: [{ id: 'c1', name: 'get_weather', arguments: '{}' }],
                },
                { role: 'tool', tool_call_id: 'c1', content: 'ok' },
                { role: 'tool', tool_call_id: 'c1', content: 'duplicate' },
              ],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      // 2. Premature continuation (user turn before pending tool result)
      await expect(
        service.execute(
          'deepseek',
          {
            prompt: 'p',
            extra: {
              tools: declaredTools,
              messages: [
                { role: 'user', content: 'hi' },
                {
                  role: 'assistant',
                  tool_calls: [{ id: 'c1', name: 'get_weather', arguments: '{}' }],
                },
                { role: 'user', content: 'interrupted' },
              ],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      // 3. Unresolved final tool call
      await expect(
        service.execute(
          'deepseek',
          {
            prompt: 'p',
            extra: {
              tools: declaredTools,
              messages: [
                { role: 'user', content: 'hi' },
                {
                  role: 'assistant',
                  tool_calls: [{ id: 'c1', name: 'get_weather', arguments: '{}' }],
                },
              ],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      // 4. Undefined tool name
      await expect(
        service.execute(
          'deepseek',
          {
            prompt: 'p',
            extra: {
              tools: declaredTools,
              messages: [
                { role: 'user', content: 'hi' },
                {
                  role: 'assistant',
                  tool_calls: [{ id: 'c1', name: 'undeclared_fn', arguments: '{}' }],
                },
                { role: 'tool', tool_call_id: 'c1', content: 'ok' },
              ],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      // 5. Malformed JSON arguments
      await expect(
        service.execute(
          'deepseek',
          {
            prompt: 'p',
            extra: {
              tools: declaredTools,
              messages: [
                { role: 'user', content: 'hi' },
                {
                  role: 'assistant',
                  tool_calls: [{ id: 'c1', name: 'get_weather', arguments: '{not-json' }],
                },
                { role: 'tool', tool_call_id: 'c1', content: 'ok' },
              ],
            },
          },
          'key-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(policySpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('dispatches valid structured request through ConnectorsService to DeepSeek fake supplier and returns decoded tool_calls', async () => {
      const service = createServiceWithMocks();
      service.register(new DeepSeekConnector());

      mockSupplierJson({
        model: 'deepseek-flash',
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Calling tool.',
              tool_calls: [
                {
                  id: 'call_svc_1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"Oslo"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      });

      const res = await service.execute(
        'deepseek',
        {
          prompt: 'fallback',
          model: 'deepseek-flash',
          extra: {
            messages: [{ role: 'user', content: 'Weather in Oslo?' }],
            tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
          },
        },
        'key-1',
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(res.status).toBe('success');
      expect(res.result).toBe('Calling tool.');
      expect(res.tool_calls).toEqual([
        {
          id: 'call_svc_1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Oslo"}' },
        },
      ]);
    });
  });
});
