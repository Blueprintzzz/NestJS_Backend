import { Inject, Injectable, Logger } from '@nestjs/common';
import { VehicleType } from '@prisma/client';
import { CustomBookingService } from '../../modules/custom-bookings/services/custom-booking.service';
import { UsersService } from '../../modules/users/services/users.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

const VEHICLE_TYPES = Object.values(VehicleType);

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    startDate: { type: 'string' },
    endDate: { type: 'string' },
    numberOfPeople: { type: 'number' },
    budget: { type: 'number' },
    pickupLocation: { type: 'string' },
    dropoffLocation: { type: 'string' },
    requestedVehicleType: { type: 'string', enum: VEHICLE_TYPES },
    destinations: { type: 'array', items: { type: 'string' } },
    requirements: { type: 'string' },
  },
  required: [],
};

function parseIsoDate(text: string): string | null {
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const d = new Date(text);
  if (!isNaN(d.getTime()) && d.getFullYear() > 2020) return d.toISOString().slice(0, 10);
  return null;
}

function detectVehicleType(text: string): VehicleType | null {
  const u = text.toUpperCase();
  for (const t of VEHICLE_TYPES) { if (u.includes(t)) return t as VehicleType; }
  if (/car/i.test(text)) return VehicleType.CAR;
  if (/suv/i.test(text)) return VehicleType.SUV;
  if (/van/i.test(text)) return VehicleType.VAN;
  if (/minibus|mini.?bus/i.test(text)) return VehicleType.MINIBUS;
  if (/luxury/i.test(text)) return VehicleType.LUXURY;
  return null;
}

@Injectable()
export class CustomTripFlow {
  private readonly logger = new Logger(CustomTripFlow.name);

  constructor(
    private readonly customBookingService: CustomBookingService,
    private readonly usersService: UsersService,
    private readonly redis: RedisService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const slots = { ...state.slots } as any;
    const today = new Date().toISOString().slice(0, 10);

    // Try model extraction on every message
    try {
      const extracted = await this.llm.structuredGenerate<any>(
        [
          { role: 'system', content: `Today is ${today}. Extract custom trip details. Return ISO dates YYYY-MM-DD. Vehicle types: ${VEHICLE_TYPES.join(', ')}.` },
          { role: 'user', content: message },
        ],
        SLOT_SCHEMA,
        { temperature: 0, think: false },
      );
      if (extracted.title && extracted.title.length >= 3) slots.title = extracted.title;
      if (extracted.description && extracted.description.length >= 10) slots.description = extracted.description;
      if (extracted.startDate) { const d = parseIsoDate(extracted.startDate); if (d) slots.startDate = d; }
      if (extracted.endDate) { const d = parseIsoDate(extracted.endDate); if (d) slots.endDate = d; }
      if (extracted.numberOfPeople >= 1) slots.numberOfPeople = extracted.numberOfPeople;
      if (extracted.budget > 0) slots.budget = extracted.budget;
      if (extracted.pickupLocation) slots.pickupLocation = extracted.pickupLocation;
      if (extracted.dropoffLocation) slots.dropoffLocation = extracted.dropoffLocation;
      if (extracted.requestedVehicleType && VEHICLE_TYPES.includes(extracted.requestedVehicleType)) {
        slots.requestedVehicleType = extracted.requestedVehicleType;
      }
      if (Array.isArray(extracted.destinations) && extracted.destinations.length) {
        slots.destinations = extracted.destinations;
      }
      if (extracted.requirements) slots.requirements = extracted.requirements;
    } catch { /* ignore */ }

    // Fallback raw extraction
    const nums = message.match(/\d+/g)?.map(Number) ?? [];
    if (!slots.numberOfPeople) { const n = nums.find((n) => n >= 1 && n <= 50); if (n) slots.numberOfPeople = n; }
    if (!slots.budget) { const b = nums.find((n) => n > 100); if (b) slots.budget = b; }
    if (!slots.startDate) { const d = parseIsoDate(message); if (d) slots.startDate = d; }
    if (!slots.requestedVehicleType) { const t = detectVehicleType(message); if (t) slots.requestedVehicleType = t; }

    // Collect required slots in order
    if (!slots.title) {
      // Auto-generate title from description if available
      if (slots.description) {
        slots.title = slots.description.slice(0, 50);
      } else {
        return { reply: 'What would you like to call this trip? (e.g. "Family beach holiday")', updatedSlots: slots, nextStep: 1 };
      }
    }
    if (!slots.description || slots.description.length < 10) {
      return { reply: `Great title! Briefly describe your trip (what you want to do, see, experience):`, updatedSlots: slots, nextStep: 2 };
    }
    if (!slots.startDate) {
      return { reply: 'What is your preferred start date? (e.g. 2026-10-01)', updatedSlots: slots, nextStep: 3 };
    }
    if (!slots.endDate) {
      return { reply: `Start: ${slots.startDate}. What is your end date?`, updatedSlots: slots, nextStep: 4 };
    }
    if (!slots.numberOfPeople || slots.numberOfPeople < 1) {
      return { reply: 'How many people will be travelling?', updatedSlots: slots, nextStep: 5 };
    }
    if (!slots.pickupLocation) {
      return { reply: 'Where should the driver pick you up? (city or address)', updatedSlots: slots, nextStep: 6 };
    }
    if (!slots.dropoffLocation) {
      // Default to same as pickup if not specified
      if (/same|back|return/.test(message.toLowerCase())) {
        slots.dropoffLocation = slots.pickupLocation;
      } else {
        return { reply: `Pickup: ${slots.pickupLocation}. Where is the drop-off location?`, updatedSlots: slots, nextStep: 7 };
      }
    }
    if (!slots.requestedVehicleType) {
      return {
        reply: 'What type of vehicle do you need?',
        quickReplies: VEHICLE_TYPES,
        updatedSlots: slots,
        nextStep: 8,
      };
    }
    if (!slots.destinations || !slots.destinations.length) {
      return { reply: 'Which destinations would you like to visit? (list them, e.g. "Kandy, Galle, Ella")', updatedSlots: slots, nextStep: 9 };
    }

    // destinations from raw message if not extracted
    if (!slots.destinations?.length) {
      slots.destinations = message.split(/[,;]/).map((s: string) => s.trim()).filter((s: string) => s.length > 1);
    }

    // All required slots collected — show confirmation
    const confirm = await createPending(
      this.redis,
      state.userId!,
      'CUSTOM_TRIP',
      {
        title: slots.title,
        description: slots.description,
        startDate: slots.startDate,
        endDate: slots.endDate,
        numberOfPeople: slots.numberOfPeople,
        budget: slots.budget ?? null,
        pickupLocation: slots.pickupLocation,
        dropoffLocation: slots.dropoffLocation,
        requestedVehicleType: slots.requestedVehicleType,
        destinations: slots.destinations,
        requirements: slots.requirements ?? null,
        requestedModelId: slots.requestedModelId ?? null,
      },
      {
        title: 'Submit Custom Trip Request',
        rows: [
          { label: 'Title', value: slots.title },
          { label: 'Dates', value: `${slots.startDate} → ${slots.endDate}` },
          { label: 'People', value: String(slots.numberOfPeople) },
          { label: 'Pickup', value: slots.pickupLocation },
          { label: 'Drop-off', value: slots.dropoffLocation },
          { label: 'Vehicle', value: slots.requestedVehicleType },
          { label: 'Destinations', value: slots.destinations.join(', ') },
          ...(slots.budget ? [{ label: 'Budget', value: `$${slots.budget}` }] : []),
          ...(slots.requirements ? [{ label: 'Requirements', value: slots.requirements.slice(0, 60) }] : []),
        ],
      },
    );

    return {
      reply: 'Here is your custom trip request. Please confirm:',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      const booking = await this.customBookingService.create(
        {
          title: input.title as string,
          description: input.description as string,
          startDate: input.startDate as string,
          endDate: input.endDate as string,
          numberOfPeople: input.numberOfPeople as number,
          budget: input.budget as number | undefined,
          pickupLocation: input.pickupLocation as string,
          dropoffLocation: input.dropoffLocation as string,
          requestedVehicleType: input.requestedVehicleType as VehicleType,
          destinations: input.destinations as string[],
          requirements: input.requirements as string | undefined,
          requestedModelId: input.requestedModelId as string | undefined,
        },
        userId,
      );
      this.logger.log(`Custom trip created: id=${booking.id} userId=${userId}`);
      return {
        reply: `✅ Custom trip request submitted! Booking number: **${booking.bookingNumber}**. Drivers will review and send offers.`,
        cards: [{
          type: 'request',
          id: booking.id,
          title: booking.title,
          subtitle: `${booking.status} · ${booking.numberOfPeople} people`,
          link: `/custom-bookings/${booking.id}`,
        }],
        links: [{ label: 'View request', url: `/custom-bookings/${booking.id}` }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Custom trip failed: ${err.message}`);
      return {
        reply: `Could not submit: ${err.message}`,
        links: [{ label: 'Try manually', url: '/custom-bookings/new' }],
        clearIntent: true,
      };
    }
  }
}
