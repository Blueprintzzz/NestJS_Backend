import { Inject, Injectable, Logger } from '@nestjs/common';
import { BookingService } from '../../modules/booking/services/booking.service';
import { PackagesService } from '../../modules/packages/services/packages.service';
import { VehiclesService } from '../../modules/vehicles/services/vehicles.service';
import { UsersService } from '../../modules/users/services/users.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

const DATE_SCHEMA = {
  type: 'object',
  properties: {
    startDate: { type: 'string', description: 'ISO date YYYY-MM-DD' },
    endDate: { type: 'string', description: 'ISO date YYYY-MM-DD' },
    numberOfPassengers: { type: 'number' },
    packageId: { type: 'string' },
    vehicleId: { type: 'string' },
  },
  required: [],
};

const PASSENGER_SCHEMA = {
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
  if (!isNaN(d.getTime()) && d.getFullYear() > 1900) return d.toISOString().slice(0, 10);
  return null;
}

@Injectable()
export class BookPackageFlow {
  private readonly logger = new Logger(BookPackageFlow.name);

  constructor(
    private readonly bookingService: BookingService,
    private readonly packagesService: PackagesService,
    private readonly vehiclesService: VehiclesService,
    private readonly usersService: UsersService,
    private readonly redis: RedisService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const slots = { ...state.slots } as any;
    const today = new Date().toISOString().slice(0, 10);

    // Extract UUID — could be packageId or vehicleId
    const uuids = [...message.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map(m => m[0]);

    // Step 0: need packageId
    if (!slots.packageId) {
      if (uuids[0]) {
        // Validate it's a real package
        try {
          await this.packagesService.getPackageById(uuids[0]);
          slots.packageId = uuids[0];
        } catch {
          return {
            reply: 'Package not found. Please browse our packages and share the package ID.',
            links: [{ label: 'Browse packages', url: '/packages' }],
            updatedSlots: slots,
            nextStep: 0,
          };
        }
      } else {
        // Show featured packages to pick from
        const featured = await this.packagesService.getFeaturedPackages();
        return {
          reply: 'Which package would you like to book? Here are our featured packages:',
          cards: featured.map((p) => ({
            type: 'package' as const,
            id: p.id,
            title: p.name,
            subtitle: `${p.duration} days · $${Number(p.basePrice)}`,
            price: Number(p.basePrice),
            currency: 'USD',
            imageUrl: p.images?.[0],
            link: `/packages/${p.id}`,
          })),
          updatedSlots: slots,
          nextStep: 0,
        };
      }
    }

    // Extract dates and passenger count via model
    if (!slots.startDate || !slots.endDate || !slots.numberOfPassengers) {
      try {
        const extracted = await this.llm.structuredGenerate<any>(
          [
            { role: 'system', content: `Today is ${today}. Extract booking details. Return ISO dates YYYY-MM-DD.` },
            { role: 'user', content: message },
          ],
          DATE_SCHEMA,
          { temperature: 0, think: false },
        );
        if (extracted.startDate) { const d = parseIsoDate(extracted.startDate); if (d) slots.startDate = d; }
        if (extracted.endDate) { const d = parseIsoDate(extracted.endDate); if (d) slots.endDate = d; }
        if (extracted.numberOfPassengers && extracted.numberOfPassengers >= 1) slots.numberOfPassengers = extracted.numberOfPassengers;
        if (extracted.vehicleId && uuids.includes(extracted.vehicleId)) slots.vehicleId = extracted.vehicleId;
      } catch { /* ignore */ }

      // Also try raw date parsing
      if (!slots.startDate) { const d = parseIsoDate(message); if (d) slots.startDate = d; }
      const nums = message.match(/\d+/g)?.map(Number) ?? [];
      if (!slots.numberOfPassengers) {
        const n = nums.find((n) => n >= 1 && n <= 50);
        if (n) slots.numberOfPassengers = n;
      }
    }

    if (!slots.startDate) {
      return { reply: 'What is your preferred start date? (e.g. 2026-10-01)', updatedSlots: slots, nextStep: 1 };
    }
    if (!slots.endDate) {
      return { reply: `Start date: ${slots.startDate}. What is your end date?`, updatedSlots: slots, nextStep: 2 };
    }

    // Validate dates
    try {
      this.bookingService.validateBookingDates(slots.startDate, slots.endDate);
    } catch (err: any) {
      const field = err.message.includes('Start') ? 'startDate' : 'endDate';
      return { reply: err.message, updatedSlots: { ...slots, [field]: undefined }, nextStep: field === 'startDate' ? 1 : 2 };
    }

    if (!slots.numberOfPassengers) {
      return { reply: 'How many passengers will be travelling?', updatedSlots: slots, nextStep: 3 };
    }

    // Step: collect lead passenger details (required by CreateBookingDto)
    if (!slots.passenger) {
      // Prefill from user profile
      if (!slots.passengerPrefillAttempted) {
        slots.passengerPrefillAttempted = true;
        try {
          const user = await this.usersService.findById(state.userId!);
          if (user) {
            slots.passengerName = slots.passengerName ?? `${user.firstName} ${user.lastName}`;
            slots.passengerEmail = slots.passengerEmail ?? user.email;
            slots.passengerPhone = slots.passengerPhone ?? user.phone ?? undefined;
          }
        } catch { /* ignore */ }
      }

      // Try to extract passenger details from message
      try {
        const extracted = await this.llm.structuredGenerate<any>(
          [{ role: 'user', content: message }],
          PASSENGER_SCHEMA,
          { temperature: 0, think: false },
        );
        if (extracted.passengerName) slots.passengerName = extracted.passengerName;
        if (extracted.email && /\S+@\S+\.\S+/.test(extracted.email)) slots.passengerEmail = extracted.email;
        if (extracted.phone) slots.passengerPhone = extracted.phone;
        if (extracted.dateOfBirth) { const d = parseIsoDate(extracted.dateOfBirth); if (d) slots.passengerDob = d; }
        if (extracted.passportNumber) slots.passengerPassport = extracted.passportNumber;
      } catch { /* ignore */ }

      if (!slots.passengerName) {
        return { reply: 'What is the lead passenger\'s full name?', updatedSlots: slots, nextStep: 4 };
      }
      if (!slots.passengerEmail) {
        return { reply: `Lead passenger: ${slots.passengerName}. What is their email?`, updatedSlots: slots, nextStep: 5 };
      }
      if (!slots.passengerPhone) {
        return { reply: 'What is their phone number?', updatedSlots: slots, nextStep: 6 };
      }
      if (!slots.passengerDob) {
        return { reply: 'What is their date of birth? (e.g. 1990-05-15)', updatedSlots: slots, nextStep: 7 };
      }

      slots.passenger = {
        passengerName: slots.passengerName,
        email: slots.passengerEmail,
        phone: slots.passengerPhone,
        dateOfBirth: slots.passengerDob,
        passportNumber: slots.passengerPassport,
      };
    }

    // Fetch package for display
    const pkg = await this.packagesService.getPackageById(slots.packageId);

    const confirm = await createPending(
      this.redis,
      state.userId!,
      'BOOK_PACKAGE',
      {
        tourPackageId: slots.packageId,
        vehicleId: slots.vehicleId ?? null,
        startDate: slots.startDate,
        endDate: slots.endDate,
        numberOfPassengers: slots.numberOfPassengers,
        passengers: [slots.passenger],
        specialRequests: slots.specialRequests ?? null,
      },
      {
        title: 'Confirm Booking',
        rows: [
          { label: 'Package', value: pkg.name },
          { label: 'Dates', value: `${slots.startDate} → ${slots.endDate}` },
          { label: 'Passengers', value: String(slots.numberOfPassengers) },
          { label: 'Lead passenger', value: slots.passengerName },
          { label: 'Email', value: slots.passengerEmail },
          ...(slots.vehicleId ? [{ label: 'Vehicle ID', value: slots.vehicleId }] : []),
        ],
        total: `$${Number(pkg.basePrice)} base price`,
      },
    );

    return {
      reply: 'Please confirm your booking:',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      const booking = await this.bookingService.createBooking(
        {
          tourPackageId: input.tourPackageId as string,
          vehicleId: input.vehicleId as string | undefined,
          startDate: input.startDate as string,
          endDate: input.endDate as string,
          numberOfPassengers: input.numberOfPassengers as number,
          passengers: input.passengers as any[],
          specialRequests: input.specialRequests as string | undefined,
        },
        userId,
      );
      this.logger.log(`Booking created: id=${booking.id} userId=${userId}`);
      return {
        reply: `✅ Booking confirmed! Your booking number is **#${booking.bookingNumber}**.`,
        cards: [{
          type: 'booking',
          id: booking.id,
          title: `#${booking.bookingNumber}`,
          subtitle: `${booking.status} · ${booking.numberOfPassengers} pax`,
          link: `/bookings/${booking.id}`,
        }],
        links: [{ label: 'View booking', url: `/bookings/${booking.id}` }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Book package failed: ${err.message}`);
      return {
        reply: `Booking failed: ${err.message}`,
        links: [{ label: 'Try manually', url: '/packages' }],
        clearIntent: true,
      };
    }
  }
}
