import { Inject, Injectable, Logger } from '@nestjs/common';
import { InquiryCategory } from '@prisma/client';
import { InquiriesService } from '../../modules/inquiries/services/inquiries.service';
import { UsersService } from '../../modules/users/services/users.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { RedisService } from '../state/redis.service';
import { ConvState, rateLimitKey } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

const CATEGORIES = Object.values(InquiryCategory);
const INQUIRY_RATE_LIMIT = 3;
const INQUIRY_RATE_WINDOW = 3600; // 1 hour

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    email: { type: 'string' },
    phone: { type: 'string' },
    subject: { type: 'string' },
    message: { type: 'string' },
    category: { type: 'string', enum: CATEGORIES },
  },
  required: [],
};

function detectCategory(text: string): InquiryCategory {
  const t = text.toLowerCase();
  if (/booking|reserv|cancel|payment/.test(t)) return InquiryCategory.BOOKING;
  if (/complaint|problem|issue|bad|wrong/.test(t)) return InquiryCategory.COMPLAINT;
  if (/suggest|idea|improve|feedback/.test(t)) return InquiryCategory.SUGGESTION;
  return InquiryCategory.GENERAL;
}

@Injectable()
export class SubmitInquiryFlow {
  private readonly logger = new Logger(SubmitInquiryFlow.name);

  constructor(
    private readonly inquiriesService: InquiriesService,
    private readonly usersService: UsersService,
    private readonly redis: RedisService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState, clientIp: string): Promise<FlowResult> {
    // Strict rate limit for inquiry submissions
    const rlKey = rateLimitKey(`inquiry:${state.userId ?? clientIp}`);
    const count = await this.redis.incr(rlKey, INQUIRY_RATE_WINDOW);
    if (count > INQUIRY_RATE_LIMIT) {
      return {
        reply: 'You have submitted too many inquiries recently. Please try again in an hour.',
        links: [{ label: 'Contact page', url: '/contact' }],
        clearIntent: true,
      };
    }

    const slots = { ...state.slots } as any;

    // Prefill from profile for logged-in users (step 0 only)
    if (state.step === 0 && state.userId) {
      try {
        const user = await this.usersService.findById(state.userId);
        if (user) {
          slots.name = slots.name ?? `${user.firstName} ${user.lastName}`;
          slots.email = slots.email ?? user.email;
          slots.phone = slots.phone ?? user.phone ?? undefined;
        }
      } catch { /* ignore */ }
    }

    // Try to extract slots from message via model
    try {
      const extracted = await this.llm.structuredGenerate<Record<string, string>>(
        [
          { role: 'system', content: 'Extract inquiry fields from the user message. Return only fields that are clearly present.' },
          { role: 'user', content: message },
        ],
        SLOT_SCHEMA,
        { temperature: 0, think: false },
      );
      if (extracted.name && extracted.name.length >= 2) slots.name = extracted.name;
      if (extracted.email && /\S+@\S+\.\S+/.test(extracted.email)) slots.email = extracted.email;
      if (extracted.phone) slots.phone = extracted.phone;
      if (extracted.subject && extracted.subject.length >= 3) slots.subject = extracted.subject;
      if (extracted.message && extracted.message.length >= 10) slots.message = extracted.message;
      if (extracted.category && CATEGORIES.includes(extracted.category as InquiryCategory)) {
        slots.category = extracted.category;
      }
    } catch { /* ignore */ }

    // Also use raw message as message/subject if short enough
    if (!slots.subject && message.length >= 3 && message.length <= 100) slots.subject = message;
    if (!slots.message && message.length >= 10) slots.message = message;
    if (!slots.category) slots.category = detectCategory(message);

    // Collect missing required slots
    if (!slots.name) {
      return { reply: 'What is your name?', updatedSlots: slots, nextStep: 1 };
    }
    if (!slots.email) {
      return { reply: `Hi ${slots.name}! What is your email address?`, updatedSlots: slots, nextStep: 2 };
    }
    if (!/\S+@\S+\.\S+/.test(slots.email)) {
      return { reply: 'That email doesn\'t look valid. Please enter a valid email address.', updatedSlots: { ...slots, email: undefined }, nextStep: 2 };
    }
    if (!slots.phone) {
      return { reply: 'What is your phone number?', updatedSlots: slots, nextStep: 3 };
    }
    if (!slots.subject) {
      return { reply: 'What is the subject of your inquiry?', updatedSlots: slots, nextStep: 4 };
    }
    if (!slots.message || slots.message.length < 10) {
      return { reply: 'Please describe your inquiry in a bit more detail (at least 10 characters).', updatedSlots: slots, nextStep: 5 };
    }

    // All slots collected — show confirmation card
    const confirm = await createPending(
      this.redis,
      state.userId ?? 'guest',
      'SUBMIT_INQUIRY',
      {
        name: slots.name,
        email: slots.email,
        phone: slots.phone,
        subject: slots.subject,
        message: slots.message,
        category: slots.category,
      },
      {
        title: 'Submit Inquiry',
        rows: [
          { label: 'Name', value: slots.name },
          { label: 'Email', value: slots.email },
          { label: 'Phone', value: slots.phone },
          { label: 'Category', value: slots.category },
          { label: 'Subject', value: slots.subject },
          { label: 'Message', value: slots.message.slice(0, 80) + (slots.message.length > 80 ? '…' : '') },
        ],
      },
    );

    return {
      reply: 'Please confirm your inquiry details:',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>): Promise<FlowResult> {
    try {
      const inquiry = await this.inquiriesService.createInquiry({
        name: input.name as string,
        email: input.email as string,
        phone: input.phone as string,
        subject: input.subject as string,
        message: input.message as string,
        category: input.category as InquiryCategory,
      });
      this.logger.log(`Inquiry submitted: id=${inquiry.id} email=${input.email}`);
      return {
        reply: `✅ Your inquiry has been submitted! Our team will get back to you at ${input.email} soon.`,
        links: [{ label: 'Contact page', url: '/contact' }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Inquiry submit failed: ${err.message}`);
      return {
        reply: 'Failed to submit your inquiry. Please try again or contact us directly.',
        links: [{ label: 'Contact page', url: '/contact' }],
        clearIntent: true,
      };
    }
  }
}
