import { Inject, Injectable } from '@nestjs/common';
import { VehicleType } from '@prisma/client';
import { VehiclesService } from '../../modules/vehicles/services/vehicles.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';

const VEHICLE_TYPES = Object.values(VehicleType);

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    startDate: { type: 'string', description: 'ISO date YYYY-MM-DD' },
    endDate: { type: 'string', description: 'ISO date YYYY-MM-DD' },
    vehicleType: { type: 'string', enum: [...VEHICLE_TYPES, null] },
    numberOfPassengers: { type: 'number' },
  },
  required: [],
};

function parseDate(text: string): string | null {
  // Match YYYY-MM-DD or common formats
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];

  // "15 July 2026", "July 15 2026"
  const d = new Date(text);
  if (!isNaN(d.getTime()) && d.getFullYear() > 2020) {
    return d.toISOString().slice(0, 10);
  }
  return null;
}

function extractVehicleType(text: string): VehicleType | null {
  const upper = text.toUpperCase();
  for (const t of VEHICLE_TYPES) {
    if (upper.includes(t)) return t as VehicleType;
  }
  if (/car/i.test(text)) return VehicleType.CAR;
  if (/suv/i.test(text)) return VehicleType.SUV;
  if (/van/i.test(text)) return VehicleType.VAN;
  if (/minibus|mini bus/i.test(text)) return VehicleType.MINIBUS;
  if (/luxury/i.test(text)) return VehicleType.LUXURY;
  return null;
}

@Injectable()
export class CheckAvailabilityFlow {
  constructor(
    private readonly vehiclesService: VehiclesService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const slots = { ...state.slots } as any;
    const today = new Date().toISOString().slice(0, 10);

    // Try to extract slots from current message
    const startDate = parseDate(message) ?? slots.startDate;
    const vehicleType = extractVehicleType(message) ?? slots.vehicleType ?? null;

    // Try model extraction if we still need dates
    if (!startDate || !slots.endDate) {
      try {
        const extracted = await this.llm.structuredGenerate<{
          startDate?: string;
          endDate?: string;
          vehicleType?: string;
          numberOfPassengers?: number;
        }>(
          [
            {
              role: 'system',
              content: `Today is ${today}. Extract travel dates and vehicle preferences from the user message. Return ISO dates (YYYY-MM-DD).`,
            },
            { role: 'user', content: message },
          ],
          SLOT_SCHEMA,
          { temperature: 0, think: false },
        );
        if (extracted.startDate && parseDate(extracted.startDate)) slots.startDate = parseDate(extracted.startDate);
        if (extracted.endDate && parseDate(extracted.endDate)) slots.endDate = parseDate(extracted.endDate);
        if (extracted.vehicleType && VEHICLE_TYPES.includes(extracted.vehicleType as VehicleType)) {
          slots.vehicleType = extracted.vehicleType;
        }
        if (extracted.numberOfPassengers) slots.numberOfPassengers = extracted.numberOfPassengers;
      } catch {
        // ignore
      }
    } else {
      if (startDate) slots.startDate = startDate;
      if (vehicleType) slots.vehicleType = vehicleType;
    }

    // Collect missing slots
    if (!slots.startDate) {
      return {
        reply: 'What is your start date? (e.g. 2026-10-01)',
        updatedSlots: slots,
        nextStep: 1,
      };
    }

    if (!slots.endDate) {
      return {
        reply: `Start date: ${slots.startDate}. What is your end date?`,
        updatedSlots: slots,
        nextStep: 2,
      };
    }

    // Validate dates
    const start = new Date(slots.startDate);
    const end = new Date(slots.endDate);
    const now = new Date();

    if (start <= now) {
      return {
        reply: 'Start date must be in the future. Please provide a future start date.',
        updatedSlots: { ...slots, startDate: undefined },
        nextStep: 1,
      };
    }
    if (end <= start) {
      return {
        reply: 'End date must be after start date. Please provide a valid end date.',
        updatedSlots: { ...slots, endDate: undefined },
        nextStep: 2,
      };
    }

    // Execute
    const vehicles = await this.vehiclesService.checkAvailability({
      startDate: slots.startDate,
      endDate: slots.endDate,
      vehicleType: slots.vehicleType ?? undefined,
    });

    if (!vehicles.length) {
      return {
        reply: `No vehicles available from ${slots.startDate} to ${slots.endDate}${slots.vehicleType ? ` (${slots.vehicleType})` : ''}. Try different dates.`,
        links: [{ label: 'Browse all vehicles', url: '/vehicles' }],
        quickReplies: ['Try different dates', 'See all vehicles'],
        clearIntent: true,
      };
    }

    return {
      reply: `${vehicles.length} vehicle(s) available from ${slots.startDate} to ${slots.endDate}:`,
      cards: vehicles.map((v: any) => ({
        type: 'vehicle' as const,
        id: v.id,
        title: v.vehicleModel?.name ?? v.type,
        subtitle: `${v.type} · ${v.capacity} seats · $${Number(v.pricePerDay)}/day`,
        price: Number(v.pricePerDay),
        currency: 'USD',
        imageUrl: v.images?.[0],
        meta: { capacity: String(v.capacity), type: v.type },
        link: `/vehicles/${v.id}`,
      })),
      quickReplies: ['Book a package', 'Vehicle recommendations'],
      clearIntent: true,
    };
  }
}
