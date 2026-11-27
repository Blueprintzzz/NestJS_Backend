import { Inject, Injectable, Logger } from '@nestjs/common';
import { BookingService } from '../../modules/booking/services/booking.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    passengerName: { type: 'string' },
    email: { type: 'string' },
    phone: { type: 'string' },
    dateOfBirth: { type: 'string', description: 'ISO date YYYY-MM-DD' },
    passportNumber: { type: 'string' },
  },
  required: [],
};

function parseIsoDate(text: string): string | null {
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const d = new Date(text);
  if (!isNaN(d.getTime()) && d.getFullYear() > 1900 && d.getFullYear() < 2020) return d.toISOString().slice(0, 10);
  return null;
}

@Injectable()
export class AddPassengerFlow {
  private readonly logger = new Logger(AddPassengerFlow.name);

  constructor(
    private readonly bookingService: BookingService,
    private readonly redis: RedisService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const slots = { ...state.slots } as any;

    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const bnMatch = message.match(/\bBK-\d{8}-[A-Z0-9]+\b/i);

    if (uuidMatch && !slots.bookingId) slots.bookingId = uuidMatch[0];

    // Resolve booking number to ID
    if (bnMatch && !slots.bookingId) {
      try {
        const b = await (this.bookingService as any).repo.findByBookingNumber(bnMatch[0].toUpperCase());
        if (b) slots.bookingId = b.id;
      } catch { /* ignore */ }
    }

    if (!slots.bookingId) {
      const result = await this.bookingService.getUserBookings(state.userId!, { page: 1, limit: 5 });
      const active = result.data.filter((b) => b.status !== 'CANCELLED' && b.status !== 'COMPLETED');
      if (!active.length) {
        return { reply: 'You have no active bookings to add a passenger to.', clearIntent: true };
      }
      return {
        reply: 'Which booking would you like to add a passenger to?',
        cards: active.map((b) => ({
          type: 'booking' as const,
          id: b.id,
          title: `#${b.bookingNumber}`,
          subtitle: `${b.status} · ${b.numberOfPassengers} pax`,
          link: `/bookings/${b.id}`,
        })),
        updatedSlots: slots,
        nextStep: 1,
      };
    }

    // Verify ownership
    try {
      const booking = await this.bookingService.getBookingById(slots.bookingId);
      if (booking.userId !== state.userId) {
        return { reply: 'Booking not found.', clearIntent: true };
      }
    } catch {
      return { reply: 'Booking not found.', clearIntent: true };
    }

    // Extract passenger details from message
    try {
      const extracted = await this.llm.structuredGenerate<any>(
        [{ role: 'user', content: message }],
        SLOT_SCHEMA,
        { temperature: 0, think: false },
      );
      if (extracted.passengerName) slots.passengerName = extracted.passengerName;
      if (extracted.email && /\S+@\S+\.\S+/.test(extracted.email)) slots.passengerEmail = extracted.email;
      if (extracted.phone) slots.passengerPhone = extracted.phone;
      if (extracted.dateOfBirth) { const d = parseIsoDate(extracted.dateOfBirth); if (d) slots.passengerDob = d; }
      if (extracted.passportNumber) slots.passengerPassport = extracted.passportNumber;
    } catch { /* ignore */ }

    // Collect missing fields
    if (!slots.passengerName) {
      return { reply: 'What is the passenger\'s full name?', updatedSlots: slots, nextStep: 2 };
    }
    if (!slots.passengerEmail) {
      return { reply: `Name: ${slots.passengerName}. What is their email address?`, updatedSlots: slots, nextStep: 3 };
    }
    if (!/\S+@\S+\.\S+/.test(slots.passengerEmail)) {
      return { reply: 'Invalid email. Please enter a valid email address.', updatedSlots: { ...slots, passengerEmail: undefined }, nextStep: 3 };
    }
    if (!slots.passengerPhone) {
      return { reply: 'What is their phone number?', updatedSlots: slots, nextStep: 4 };
    }
    if (!slots.passengerDob) {
      return { reply: 'What is their date of birth? (e.g. 1990-05-15)', updatedSlots: slots, nextStep: 5 };
    }

    const confirm = await createPending(
      this.redis,
      state.userId!,
      'ADD_PASSENGER',
      {
        bookingId: slots.bookingId,
        passengerName: slots.passengerName,
        email: slots.passengerEmail,
        phone: slots.passengerPhone,
        dateOfBirth: slots.passengerDob,
        passportNumber: slots.passengerPassport ?? null,
      },
      {
        title: 'Add Passenger',
        rows: [
          { label: 'Name', value: slots.passengerName },
          { label: 'Email', value: slots.passengerEmail },
          { label: 'Phone', value: slots.passengerPhone },
          { label: 'Date of birth', value: slots.passengerDob },
          ...(slots.passengerPassport ? [{ label: 'Passport', value: slots.passengerPassport }] : []),
        ],
      },
    );

    return {
      reply: 'Please confirm the passenger details:',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      // Re-verify ownership before executing
      const booking = await this.bookingService.getBookingById(input.bookingId as string);
      if (booking.userId !== userId) {
        return { reply: 'Unauthorized.', clearIntent: true };
      }
      const passenger = await this.bookingService.addPassenger(input.bookingId as string, {
        passengerName: input.passengerName as string,
        email: input.email as string,
        phone: input.phone as string,
        dateOfBirth: input.dateOfBirth as string,
        passportNumber: input.passportNumber as string | undefined,
      });
      this.logger.log(`Passenger added: bookingId=${input.bookingId} userId=${userId}`);
      return {
        reply: `✅ Passenger **${passenger.passengerName}** added to the booking.`,
        links: [{ label: 'View booking', url: `/bookings/${input.bookingId}` }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Add passenger failed: ${err.message}`);
      return {
        reply: `Could not add passenger: ${err.message}`,
        links: [{ label: 'View booking', url: `/bookings/${input.bookingId}` }],
        clearIntent: true,
      };
    }
  }
}
