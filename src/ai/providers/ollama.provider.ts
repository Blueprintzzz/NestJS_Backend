import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { ILlmProvider, LlmMessage, LlmOptions } from '../interfaces/llm.provider.interface';

@Injectable()
export class OllamaProvider implements ILlmProvider {
  private readonly logger = new Logger(OllamaProvider.name);
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly defaultNumCtx: number;
  private readonly defaultTemperature: number;
  private readonly defaultThink: boolean;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly config: ConfigService) {
    this.baseUrl = config.get<string>('OLLAMA_URL') ?? 'http://localhost:11434';
    this.model = config.get<string>('AI_MODEL') ?? 'qwen3:1.7b';
    this.defaultNumCtx = parseInt(config.get<string>('AI_NUM_CTX') ?? '4096', 10);
    this.defaultTemperature = parseFloat(config.get<string>('AI_TEMPERATURE') ?? '0');
    this.defaultThink = (config.get<string>('AI_THINK') ?? 'false') === 'true';
    this.defaultTimeoutMs = parseInt(config.get<string>('AI_TIMEOUT_MS') ?? '20000', 10);
  }

  async generate(messages: LlmMessage[], options?: LlmOptions): Promise<string> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    this.logger.debug(`generate model=${this.model} messages=${messages.length} timeout=${timeoutMs}ms`);
    try {
      const res = await axios.post(
        `${this.baseUrl}/api/chat`,
        {
          model: this.model,
          messages,
          stream: false,
          think: options?.think ?? this.defaultThink,
          options: {
            temperature: options?.temperature ?? this.defaultTemperature,
            num_ctx: options?.numCtx ?? this.defaultNumCtx,
          },
        },
        { timeout: timeoutMs },
      );
      const content = res.data.message.content as string;
      this.logger.debug(`generate ok responseLength=${content.length}`);
      return content;
    } catch (err: any) {
      this.logger.error(
        `generate FAILED model=${this.model} url=${this.baseUrl}\n` +
        `  message: ${String(err.message).replace(/[\r\n]/g, '')}\n` +
        `  code: ${err.code ?? 'none'} status: ${err.response?.status ?? 'none'}`,
      );
      throw err;
    }
  }

  async structuredGenerate<T = unknown>(
    messages: LlmMessage[],
    schema: Record<string, unknown>,
    options?: LlmOptions,
  ): Promise<T> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;
    this.logger.debug(`structuredGenerate model=${this.model} messages=${messages.length} timeout=${timeoutMs}ms`);
    try {
      const res = await axios.post(
        `${this.baseUrl}/api/chat`,
        {
          model: this.model,
          messages,
          stream: false,
          format: schema,
          think: options?.think ?? this.defaultThink,
          options: {
            temperature: options?.temperature ?? this.defaultTemperature,
            num_ctx: options?.numCtx ?? this.defaultNumCtx,
          },
        },
        { timeout: timeoutMs },
      );
      const raw: string = res.data.message.content;
      this.logger.debug(`structuredGenerate ok raw=${raw.slice(0, 120)}`);
      return JSON.parse(raw) as T;
    } catch (err: any) {
      this.logger.error(
        `structuredGenerate FAILED model=${this.model} url=${this.baseUrl}\n` +
        `  message: ${String(err.message).replace(/[\r\n]/g, '')}\n` +
        `  code: ${err.code ?? 'none'} status: ${err.response?.status ?? 'none'}`,
      );
      throw err;
    }
  }
}
