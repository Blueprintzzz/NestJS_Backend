export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmOptions {
  temperature?: number;
  numCtx?: number;
  think?: boolean;
  timeoutMs?: number;
}

export interface ILlmProvider {
  /** Free-form chat completion */
  generate(messages: LlmMessage[], options?: LlmOptions): Promise<string>;

  /** Structured output — returns parsed JSON matching the provided JSON Schema */
  structuredGenerate<T = unknown>(
    messages: LlmMessage[],
    schema: Record<string, unknown>,
    options?: LlmOptions,
  ): Promise<T>;
}

export const LLM_PROVIDER = 'LLM_PROVIDER';
