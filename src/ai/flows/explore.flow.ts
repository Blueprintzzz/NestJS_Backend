import { Inject, Injectable } from '@nestjs/common';
import { DestinationsService } from '../../modules/destinations/services/destinations.service';
import { ExperiencesService } from '../../modules/experiences/services/experiences.service';
import { VehiclesService } from '../../modules/vehicles/services/vehicles.service';
import { ILlmProvider, LLM_PROVIDER } from '../interfaces/llm.provider.interface';
import { ConvState } from '../state/conversation.state';
import { ChatCard, FlowResult } from './flow.types';

const SLOT_SCHEMA = {
  type: 'object',
  properties: {
    subIntent: { type: 'string', enum: ['destinations', 'experiences', 'vehicles', 'recommendations', 'unknown'] },
    numberOfTravelers: { type: 'number' },
    budget: { type: 'number' },
    tripDays: { type: 'number' },
  },
  required: ['subIntent'],
};

@Injectable()
export class ExploreFlow {
  constructor(
    private readonly destinationsService: DestinationsService,
    private readonly experiencesService: ExperiencesService,
    private readonly vehiclesService: VehiclesService,
    @Inject(LLM_PROVIDER) private readonly llm: ILlmProvider,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const lower = message.toLowerCase();

    // Fast keyword routing
    if (/destination|place|location|where to go|spot/.test(lower)) {
      return this.exploreDestinations(message);
    }
    if (/experience|activity|thing to do|adventure activity/.test(lower)) {
      return this.exploreExperiences(message);
    }
    if (/recommend.*vehicle|vehicle.*recommend|best vehicle|which vehicle|what vehicle/.test(lower)) {
      return this.handleRecommendations(message, state);
    }
    if (/vehicle|car|van|suv|minibus|transport/.test(lower)) {
      return this.exploreVehicles();
    }

    // Slot-based extraction for recommendations
    if (state.slots.subIntent === 'recommendations') {
      return this.handleRecommendations(message, state);
    }

    // Ask model to classify sub-intent
    try {
      const extracted = await this.llm.structuredGenerate<{
        subIntent: string;
        numberOfTravelers?: number;
        budget?: number;
        tripDays?: number;
      }>(
        [{ role: 'user', content: message }],
        SLOT_SCHEMA,
        { temperature: 0, think: false },
      );

      if (extracted.subIntent === 'destinations') return this.exploreDestinations(message);
      if (extracted.subIntent === 'experiences') return this.exploreExperiences(message);
      if (extracted.subIntent === 'vehicles') return this.exploreVehicles();
      if (extracted.subIntent === 'recommendations') {
        const merged = { ...state.slots, ...extracted, subIntent: 'recommendations' };
        return this.handleRecommendations(message, { ...state, slots: merged });
      }
    } catch {
      // fall through
    }

    return {
      reply: 'What would you like to explore?',
      quickReplies: ['Destinations', 'Experiences', 'Vehicles', 'Vehicle recommendations'],
      clearIntent: true,
    };
  }

  private async exploreDestinations(message: string): Promise<FlowResult> {
    const lower = message.toLowerCase();
    const featured = /featured|popular|top/.test(lower);

    if (featured) {
      const dests = await this.destinationsService.getFeatured();
      return {
        reply: 'Featured destinations:',
        cards: dests.map((d: any) => ({
          type: 'destination' as const,
          id: d.id,
          title: d.name,
          subtitle: d.category,
          imageUrl: d.coverImage ?? d.images?.[0],
          meta: { district: d.district ?? '', season: d.bestVisitingSeason ?? '' },
          link: `/destinations/${d.id}`,
        })),
        quickReplies: ['Beach destinations', 'Mountain destinations', 'Temple destinations'],
        clearIntent: true,
      };
    }

    const result = await this.destinationsService.getAll({ page: 1, limit: 8 });
    const data = (result as any).data ?? result;
    return {
      reply: 'Here are our destinations:',
      cards: (Array.isArray(data) ? data : []).map((d: any) => ({
        type: 'destination' as const,
        id: d.id,
        title: d.name,
        subtitle: d.category,
        imageUrl: d.coverImage ?? d.images?.[0],
        meta: { district: d.district ?? '' },
        link: `/destinations/${d.id}`,
      })),
      quickReplies: ['Featured destinations', 'Experiences', 'Vehicles'],
      clearIntent: true,
    };
  }

  private async exploreExperiences(message: string): Promise<FlowResult> {
    const lower = message.toLowerCase();
    const featured = /featured|popular|top/.test(lower);

    if (featured) {
      const exps = await this.experiencesService.getFeatured();
      return {
        reply: 'Featured experiences:',
        cards: exps.map((e: any) => ({
          type: 'experience' as const,
          id: e.id,
          title: e.name,
          subtitle: e.category,
          price: Number(e.price),
          currency: 'USD',
          imageUrl: e.image ?? e.images?.[0],
          meta: { duration: e.duration, location: e.location ?? '' },
          link: `/experiences/${e.id}`,
        })),
        quickReplies: ['Adventure experiences', 'Cultural experiences', 'Destinations'],
        clearIntent: true,
      };
    }

    const result = await this.experiencesService.getAll({ page: 1, limit: 8 });
    return {
      reply: 'Here are our experiences:',
      cards: result.data.map((e: any) => ({
        type: 'experience' as const,
        id: e.id,
        title: e.name,
        subtitle: e.category,
        price: Number(e.price),
        currency: 'USD',
        imageUrl: e.image ?? e.images?.[0],
        meta: { duration: e.duration },
        link: `/experiences/${e.id}`,
      })),
      quickReplies: ['Featured experiences', 'Destinations', 'Vehicles'],
      clearIntent: true,
    };
  }

  private async exploreVehicles(): Promise<FlowResult> {
    const result = await this.vehiclesService.getAllVehicles({ page: 1, limit: 8 });
    return {
      reply: 'Available vehicles:',
      cards: result.data.map((v: any) => ({
        type: 'vehicle' as const,
        id: v.id,
        title: v.vehicleModel?.name ?? v.type,
        subtitle: `${v.type} · ${v.capacity} seats`,
        price: Number(v.pricePerDay),
        currency: 'USD',
        imageUrl: v.images?.[0],
        meta: { capacity: String(v.capacity), type: v.type },
        link: `/vehicles/${v.id}`,
      })),
      quickReplies: ['Vehicle recommendations', 'Check availability', 'Book a package'],
      clearIntent: true,
    };
  }

  private async handleRecommendations(message: string, state: ConvState): Promise<FlowResult> {
    const slots = state.slots as any;

    // Extract numbers from message
    const nums = message.match(/\d+/g)?.map(Number) ?? [];

    if (!slots.numberOfTravelers) {
      const n = nums[0];
      if (n && n >= 1 && n <= 50) {
        slots.numberOfTravelers = n;
      } else {
        return {
          reply: 'How many travelers are in your group?',
          updatedSlots: { ...slots, subIntent: 'recommendations' },
          nextStep: 1,
        };
      }
    }

    if (!slots.budget) {
      const b = nums.find((n) => n > 100);
      if (b) {
        slots.budget = b;
      } else {
        return {
          reply: `Got it, ${slots.numberOfTravelers} travelers. What is your total budget in USD?`,
          updatedSlots: slots,
          nextStep: 2,
        };
      }
    }

    if (!slots.tripDays) {
      const d = nums.find((n) => n >= 1 && n <= 30);
      if (d) {
        slots.tripDays = d;
      } else {
        return {
          reply: `Budget noted ($${slots.budget}). How many days is the trip?`,
          updatedSlots: slots,
          nextStep: 3,
        };
      }
    }

    const vehicles = await this.vehiclesService.getRecommendations(
      slots.numberOfTravelers,
      slots.budget,
      slots.tripDays,
    );

    if (!vehicles.length) {
      return {
        reply: `No vehicles match ${slots.numberOfTravelers} travelers, $${slots.budget} budget, ${slots.tripDays} days. Try adjusting your budget.`,
        links: [{ label: 'Browse all vehicles', url: '/vehicles' }],
        clearIntent: true,
      };
    }

    return {
      reply: `Top vehicle recommendations for ${slots.numberOfTravelers} travelers, $${slots.budget} budget, ${slots.tripDays} days:`,
      cards: vehicles.map((v: any) => ({
        type: 'vehicle' as const,
        id: v.id,
        title: v.vehicleModel?.name ?? v.type,
        subtitle: `${v.type} · ${v.capacity} seats · $${Number(v.pricePerDay)}/day`,
        price: Number(v.pricePerDay),
        currency: 'USD',
        imageUrl: v.images?.[0],
        meta: { capacity: String(v.capacity) },
        link: `/vehicles/${v.id}`,
      })),
      quickReplies: ['Check availability', 'Book a package'],
      clearIntent: true,
    };
  }
}
