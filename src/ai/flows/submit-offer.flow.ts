import { Inject, Injectable, Logger } from '@nestjs/common';
import { CustomBookingService } from '../../modules/custom-bookings/services/custom-booking.service';
import { VehiclesService } from '../../modules/vehicles/services/vehicles.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    price: { type: 'number' },
    validUntil: { type: 'string', description: 'ISO date YYYY-MM-DD' },
    message: { type: 'string' },
    eta: { type: 'string' },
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

@Injectable()
export class SubmitOfferFlow {
  private readonly logger = new Logger(SubmitOfferFlow.name);

  constructor(
    private readonly customBookingService: CustomBookingService,
    private readonly vehiclesService: VehiclesService,
    private readonly redis: RedisService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const slots = { ...state.slots } as any;
    const uuids = [...message.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map(m => m[0]);

    if (uuids[0] && !slots.bookingId) slots.bookingId = uuids[0];
    if (uuids[1] && !slots.vehicleId) slots.vehicleId = uuids[1];

    // Step 1: pick a booking request
    if (!slots.bookingId) {
      const result = await this.customBookingService.getAvailableForDriver(state.userId!, { page: 1, limit: 10 });
      if (!result.data.length) {
        return {
          reply: 'No open requests match your vehicle types right now.',
          quickReplies: ['Available requests'],
          clearIntent: true,
        };
      }
      return {
        reply: 'Which custom booking request would you like to submit an offer for?',
        cards: result.data.map((b) => ({
          type: 'request' as const,
          id: b.id,
          title: b.title,
          subtitle: `${b.numberOfPeople} people · ${b.requestedVehicleType}`,
          meta: {
            start: b.startDate.toISOString().slice(0, 10),
            end: b.endDate.toISOString().slice(0, 10),
            budget: b.budget ? `$${Number(b.budget)}` : 'Open',
          },
          link: `/custom-bookings/${b.id}`,
        })),
        updatedSlots: slots,
        nextStep: 1,
      };
    }

    // Step 2: pick a vehicle
    if (!slots.vehicleId) {
      const vehicles = await this.vehiclesService.getMyVehicles(state.userId!);
      if (!vehicles.length) {
        return {
          reply: 'You have no vehicles registered. Please add a vehicle first.',
          links: [{ label: 'Add vehicle', url: '/vehicles/new' }],
          clearIntent: true,
        };
      }
      if (vehicles.length === 1) {
        slots.vehicleId = vehicles[0].id;
      } else {
        return {
          reply: 'Which of your vehicles will you use for this trip?',
          cards: vehicles.map((v: any) => ({
            type: 'vehicle' as const,
            id: v.id,
            title: v.vehicleModel?.name ?? v.type,
            subtitle: `${v.type} · ${v.capacity} seats`,
            meta: { registration: v.registrationNumber },
            link: `/vehicles/${v.id}`,
          })),
          updatedSlots: slots,
          nextStep: 2,
        };
      }
    }

    // Extract offer details from message
    try {
      const extracted = await this.llm.structuredGenerate<any>(
        [{ role: 'user', content: message }],
        SLOT_SCHEMA,
        { temperature: 0, think: false },
      );
      if (extracted.price > 0) slots.price = extracted.price;
      if (extracted.validUntil) { const d = parseIsoDate(extracted.validUntil); if (d) slots.validUntil = d; }
      if (extracted.message) slots.offerMessage = extracted.message;
      if (extracted.eta) slots.eta = extracted.eta;
    } catch { /* ignore */ }

    // Fallback: extract price from message
    if (!slots.price) {
      const priceMatch = message.match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
      if (priceMatch) { const p = parseFloat(priceMatch[1]); if (p > 0) slots.price = p; }
    }
    if (!slots.validUntil) { const d = parseIsoDate(message); if (d) slots.validUntil = d; }

    // Collect missing slots
    if (!slots.price) {
      return { reply: 'What price are you offering for this trip? (e.g. $650)', updatedSlots: slots, nextStep: 3 };
    }
    if (!slots.validUntil) {
      // Default: 3 days from now
      const defaultDate = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
      return {
        reply: `Price: $${slots.price}. Until when is this offer valid? (e.g. ${defaultDate})`,
        updatedSlots: slots,
        nextStep: 4,
      };
    }

    // Validate validUntil is future
    if (new Date(slots.validUntil) <= new Date()) {
      return { reply: 'The offer validity date must be in the future.', updatedSlots: { ...slots, validUntil: undefined }, nextStep: 4 };
    }

    // Verify vehicle belongs to driver
    try {
      const vehicle = await this.vehiclesService.getVehicleById(slots.vehicleId);
      if ((vehicle as any).driverId !== state.userId) {
        return { reply: 'That vehicle does not belong to you.', updatedSlots: { ...slots, vehicleId: undefined }, nextStep: 2 };
      }
      slots.vehicleName = (vehicle as any).vehicleModel?.name ?? vehicle.type;
    } catch {
      return { reply: 'Vehicle not found.', updatedSlots: { ...slots, vehicleId: undefined }, nextStep: 2 };
    }

    const confirm = await createPending(
      this.redis,
      state.userId!,
      'SUBMIT_OFFER',
      {
        customBookingId: slots.bookingId,
        vehicleId: slots.vehicleId,
        price: slots.price,
        validUntil: slots.validUntil,
        message: slots.offerMessage ?? null,
        eta: slots.eta ?? null,
      },
      {
        title: 'Submit Driver Offer',
        rows: [
          { label: 'Vehicle', value: slots.vehicleName },
          { label: 'Price', value: `$${slots.price}` },
          { label: 'Valid until', value: slots.validUntil },
          ...(slots.offerMessage ? [{ label: 'Message', value: slots.offerMessage.slice(0, 80) }] : []),
          ...(slots.eta ? [{ label: 'ETA', value: slots.eta }] : []),
        ],
        total: `$${slots.price}`,
      },
    );

    return {
      reply: 'Please confirm your offer:',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      const offer = await this.customBookingService.createOffer(
        input.customBookingId as string,
        userId,
        {
          vehicleId: input.vehicleId as string,
          price: input.price as number,
          validUntil: input.validUntil as string,
          message: input.message as string | undefined,
          eta: input.eta as string | undefined,
        },
      );
      this.logger.log(`Offer submitted: id=${offer.id} driverId=${userId} price=${input.price}`);
      return {
        reply: `✅ Offer of **$${input.price}** submitted! The tourist will be notified.`,
        links: [{ label: 'My offers', url: '/custom-bookings/driver/my-offers' }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Submit offer failed: ${err.message}`);
      return {
        reply: `Could not submit offer: ${err.message}`,
        links: [{ label: 'Available requests', url: '/custom-bookings/driver/available' }],
        clearIntent: true,
      };
    }
  }
}
