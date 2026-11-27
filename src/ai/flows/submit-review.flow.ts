import { Inject, Injectable, Logger } from '@nestjs/common';
import { BookingStatus } from '@prisma/client';
import { BookingService } from '../../modules/booking/services/booking.service';
import { ReviewsService } from '../../modules/reviews/services/reviews.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    rating: { type: 'number', minimum: 1, maximum: 5 },
    title: { type: 'string' },
    description: { type: 'string' },
  },
  required: [],
};

const STAR_MAP: Record<string, number> = {
  'one': 1, '1': 1, 'terrible': 1, 'awful': 1,
  'two': 2, '2': 2, 'poor': 2, 'bad': 2,
  'three': 3, '3': 3, 'ok': 3, 'okay': 3, 'average': 3,
  'four': 4, '4': 4, 'good': 4, 'great': 4,
  'five': 5, '5': 5, 'excellent': 5, 'amazing': 5, 'perfect': 5,
};

function extractRating(text: string): number | null {
  const starMatch = text.match(/(\d)\s*(?:star|\/5)/i);
  if (starMatch) { const n = parseInt(starMatch[1]); if (n >= 1 && n <= 5) return n; }
  const lower = text.toLowerCase();
  for (const [word, val] of Object.entries(STAR_MAP)) {
    if (lower.includes(word)) return val;
  }
  return null;
}

@Injectable()
export class SubmitReviewFlow {
  private readonly logger = new Logger(SubmitReviewFlow.name);

  constructor(
    private readonly bookingService: BookingService,
    private readonly reviewsService: ReviewsService,
    private readonly redis: RedisService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const slots = { ...state.slots } as any;

    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch && !slots.bookingId) slots.bookingId = uuidMatch[0];

    // Find completed bookings if no bookingId
    if (!slots.bookingId) {
      const result = await this.bookingService.getUserBookings(state.userId!, {
        page: 1,
        limit: 10,
        status: BookingStatus.COMPLETED,
      });

      if (!result.data.length) {
        return {
          reply: 'You have no completed bookings to review yet.',
          quickReplies: ['My bookings', 'Browse packages'],
          clearIntent: true,
        };
      }
      if (result.data.length === 1) {
        slots.bookingId = result.data[0].id;
      } else {
        return {
          reply: 'Which booking would you like to review?',
          cards: result.data.map((b) => ({
            type: 'booking' as const,
            id: b.id,
            title: `#${b.bookingNumber}`,
            subtitle: `Completed · ${b.startDate.toISOString().slice(0, 10)}`,
            link: `/bookings/${b.id}`,
          })),
          updatedSlots: slots,
          nextStep: 1,
        };
      }
    }

    // Verify booking is completed and owned by user
    try {
      const booking = await this.bookingService.getBookingById(slots.bookingId);
      if (booking.userId !== state.userId) {
        return { reply: 'Booking not found.', clearIntent: true };
      }
      if (booking.status !== BookingStatus.COMPLETED) {
        return {
          reply: 'You can only review completed bookings.',
          links: [{ label: 'My bookings', url: '/bookings' }],
          clearIntent: true,
        };
      }
    } catch {
      return { reply: 'Booking not found.', clearIntent: true };
    }

    // Extract review content from message
    try {
      const extracted = await this.llm.structuredGenerate<any>(
        [
          { role: 'system', content: 'Extract review details. Rating must be 1-5.' },
          { role: 'user', content: message },
        ],
        SLOT_SCHEMA,
        { temperature: 0, think: false },
      );
      if (extracted.rating >= 1 && extracted.rating <= 5) slots.rating = Math.round(extracted.rating);
      if (extracted.title && extracted.title.length >= 3) slots.reviewTitle = extracted.title;
      if (extracted.description && extracted.description.length >= 10) slots.reviewDescription = extracted.description;
    } catch { /* ignore */ }

    // Fallback rating extraction
    if (!slots.rating) { const r = extractRating(message); if (r) slots.rating = r; }

    // Use message as description if long enough
    if (!slots.reviewDescription && message.length >= 10 && !uuidMatch) {
      slots.reviewDescription = message;
    }

    // Collect missing slots
    if (!slots.rating) {
      return {
        reply: 'How would you rate this trip? (1–5 stars)',
        quickReplies: ['⭐ 1', '⭐⭐ 2', '⭐⭐⭐ 3', '⭐⭐⭐⭐ 4', '⭐⭐⭐⭐⭐ 5'],
        updatedSlots: slots,
        nextStep: 2,
      };
    }
    if (!slots.reviewTitle || slots.reviewTitle.length < 3) {
      return { reply: `${slots.rating} stars! Give your review a short title:`, updatedSlots: slots, nextStep: 3 };
    }
    if (!slots.reviewDescription || slots.reviewDescription.length < 10) {
      return { reply: 'Write a brief description of your experience (at least 10 characters):', updatedSlots: slots, nextStep: 4 };
    }

    const stars = '⭐'.repeat(slots.rating);
    const confirm = await createPending(
      this.redis,
      state.userId!,
      'SUBMIT_REVIEW',
      {
        bookingId: slots.bookingId,
        rating: slots.rating,
        title: slots.reviewTitle,
        description: slots.reviewDescription,
        images: [],
      },
      {
        title: 'Submit Review',
        rows: [
          { label: 'Rating', value: `${stars} (${slots.rating}/5)` },
          { label: 'Title', value: slots.reviewTitle },
          { label: 'Review', value: slots.reviewDescription.slice(0, 100) + (slots.reviewDescription.length > 100 ? '…' : '') },
        ],
      },
    );

    return {
      reply: 'Please confirm your review:',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      const review = await this.reviewsService.createReview(
        {
          bookingId: input.bookingId as string,
          rating: input.rating as number,
          title: input.title as string,
          description: input.description as string,
          images: [],
        },
        userId,
      );
      this.logger.log(`Review submitted: id=${review.id} userId=${userId}`);
      return {
        reply: '✅ Review submitted! It will appear once approved by our team.',
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Review submit failed: ${err.message}`);
      return {
        reply: `Could not submit review: ${err.message}`,
        links: [{ label: 'My bookings', url: '/bookings' }],
        clearIntent: true,
      };
    }
  }
}
