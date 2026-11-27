import { Inject, Injectable, Logger } from '@nestjs/common';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { Intent } from './intent.enum';

const INTENT_VALUES = Object.values(Intent);

// Keyword/regex fallback map — checked before calling the model
const KEYWORD_MAP: Array<{ pattern: RegExp; intent: Intent }> = [
  { pattern: /\b(package|tour|itinerary|inclusion|featured)\b/i, intent: Intent.FIND_PACKAGES },
  { pattern: /\b(destination|experience|vehicle|driver|recommend)\b/i, intent: Intent.EXPLORE },
  { pattern: /\b(availab|free|open|check.*date|date.*check)\b/i, intent: Intent.CHECK_AVAILABILITY },
  { pattern: /\b(my booking|my trip|my reservation)\b/i, intent: Intent.MY_BOOKINGS },
  { pattern: /\b(booking status|status of|track.*booking)\b/i, intent: Intent.BOOKING_STATUS },
  { pattern: /\b(balance|remaining|owe|due|payment)\b/i, intent: Intent.BALANCE_DUE },
  { pattern: /\b(custom request|my request|custom booking)\b/i, intent: Intent.MY_CUSTOM_REQUESTS },
  { pattern: /\b(view offer|see offer|offers? for)\b/i, intent: Intent.VIEW_OFFERS },
  { pattern: /\b(available request|open request|pending request)\b/i, intent: Intent.AVAILABLE_REQUESTS },
  { pattern: /\b(my offer|offer i submitted|submitted offer)\b/i, intent: Intent.MY_OFFERS },
  { pattern: /\b(book package|book tour|reserve package)\b/i, intent: Intent.BOOK_PACKAGE },
  { pattern: /\b(custom trip|plan.*trip|custom tour|create.*trip)\b/i, intent: Intent.CUSTOM_TRIP },
  { pattern: /\b(accept offer)\b/i, intent: Intent.ACCEPT_OFFER },
  { pattern: /\b(reject offer|decline offer)\b/i, intent: Intent.REJECT_OFFER },
  { pattern: /\b(cancel booking|cancel my booking|cancel trip)\b/i, intent: Intent.CANCEL_BOOKING },
  { pattern: /\b(add passenger|add travell?er|add person)\b/i, intent: Intent.ADD_PASSENGER },
  { pattern: /\b(submit review|write review|leave review|rate)\b/i, intent: Intent.SUBMIT_REVIEW },
  { pattern: /\b(inquiry|enquiry|contact|question|ask)\b/i, intent: Intent.SUBMIT_INQUIRY },
  { pattern: /\b(submit offer|make offer|send offer|price offer)\b/i, intent: Intent.SUBMIT_OFFER },
  { pattern: /\b(help|menu|what can|hi|hello|start)\b/i, intent: Intent.UNKNOWN },
];

const INTENT_SCHEMA = {
  type: 'object',
  properties: {
    intent: { type: 'string', enum: INTENT_VALUES },
  },
  required: ['intent'],
};

const SYSTEM_PROMPT = `You are an intent classifier for a travel booking chatbot.
Classify the user message into exactly one intent from this list:
${INTENT_VALUES.join(', ')}

Rules:
- FIND_PACKAGES: user wants to browse or get details about tour packages
- EXPLORE: user wants to explore destinations, experiences, vehicles, or drivers
- CHECK_AVAILABILITY: user wants to check if vehicles are available for dates
- MY_BOOKINGS: user wants to see their own package bookings list
- BOOKING_STATUS: user asks about the status of a specific booking
- BALANCE_DUE: user asks about payment balance or remaining amount
- MY_CUSTOM_REQUESTS: user wants to see their custom trip requests
- VIEW_OFFERS: user wants to see driver offers on their custom request
- AVAILABLE_REQUESTS: driver wants to see open custom booking requests
- MY_OFFERS: driver wants to see offers they submitted
- BOOK_PACKAGE: user wants to book a tour package
- CUSTOM_TRIP: user wants to create a custom trip request
- ACCEPT_OFFER: user wants to accept a driver offer
- REJECT_OFFER: user wants to reject a driver offer
- CANCEL_BOOKING: user wants to cancel a booking
- ADD_PASSENGER: user wants to add a passenger to a booking
- SUBMIT_REVIEW: user wants to submit a review
- SUBMIT_INQUIRY: user wants to send an inquiry or contact support
- SUBMIT_OFFER: driver wants to submit a price offer on a custom request
- UNKNOWN: none of the above

Respond with JSON only.`;

@Injectable()
export class IntentRouterService {
  private readonly logger = new Logger(IntentRouterService.name);

  constructor(@Inject(LLM_PROVIDER) private readonly llm: ILlmProvider) {}

  async classify(message: string): Promise<Intent> {
    // 1. Keyword fallback first (fast, no model call)
    for (const { pattern, intent } of KEYWORD_MAP) {
      if (pattern.test(message)) {
        this.logger.debug(`classify keyword-match intent=${intent}`);
        return intent;
      }
    }

    // 2. Model structured output
    this.logger.debug(`classify no-keyword-match, calling model...`);
    try {
      const result = await this.llm.structuredGenerate<{ intent: string }>(
        [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: message },
        ],
        INTENT_SCHEMA,
        { temperature: 0, think: false },
      );
      const intent = result?.intent as Intent;
      if (INTENT_VALUES.includes(intent)) {
        this.logger.debug(`classify model-result intent=${intent}`);
        return intent;
      }
      this.logger.warn(`classify model returned unknown intent: ${String(intent).replace(/[\r\n]/g, '')}`);
    } catch (err: any) {
      this.logger.warn(
        `classify model call FAILED\n` +
        `  message: ${String(err.message).replace(/[\r\n]/g, '')}\n` +
        `  code: ${err.code ?? 'none'} — falling back to UNKNOWN`,
      );
    }

    return Intent.UNKNOWN;
  }
}
