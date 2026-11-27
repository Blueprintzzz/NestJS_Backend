import { Injectable } from '@nestjs/common';
import { CustomBookingStatus, OfferStatus } from '@prisma/client';
import { CustomBookingService } from '../../modules/custom-bookings/services/custom-booking.service';
import { CustomBookingEntity, DriverOfferEntity } from '../../modules/custom-bookings/entities/custom-booking.entity';
import { ConvState } from '../state/conversation.state';
import { ChatCard, FlowResult } from './flow.types';

const STATUS_EMOJI: Record<CustomBookingStatus, string> = {
  PENDING: '🕐',
  OFFER_RECEIVED: '📬',
  CONFIRMED: '✅',
  IN_PROGRESS: '🚗',
  COMPLETED: '🏁',
  CANCELLED: '❌',
};

const OFFER_EMOJI: Record<OfferStatus, string> = {
  PENDING: '⏳',
  ACCEPTED: '✅',
  REJECTED: '❌',
  EXPIRED: '⌛',
};

function requestToCard(b: CustomBookingEntity): ChatCard {
  return {
    type: 'request',
    id: b.id,
    title: b.title,
    subtitle: `${STATUS_EMOJI[b.status]} ${b.status} · ${b.numberOfPeople} people`,
    meta: {
      start: b.startDate.toISOString().slice(0, 10),
      end: b.endDate.toISOString().slice(0, 10),
      vehicle: b.requestedVehicleType,
      budget: b.budget ? `$${Number(b.budget)}` : 'Not set',
    },
    link: `/custom-bookings/${b.id}`,
  };
}

function offerToCard(o: DriverOfferEntity): ChatCard {
  return {
    type: 'offer',
    id: o.id,
    title: `Offer — $${Number(o.price)}`,
    subtitle: `${OFFER_EMOJI[o.status]} ${o.status} · Valid until ${o.validUntil.toISOString().slice(0, 10)}`,
    price: Number(o.price),
    currency: 'USD',
    meta: {
      eta: o.eta ?? '',
      message: o.message ?? '',
    },
    link: `/custom-bookings/${o.customBookingId}`,
  };
}

@Injectable()
export class MyCustomRequestsFlow {
  constructor(private readonly customBookingService: CustomBookingService) {}

  async handleMyRequests(state: ConvState): Promise<FlowResult> {
    const result = await this.customBookingService.findMine(state.userId!, { page: 1, limit: 10 });

    if (!result.data.length) {
      return {
        reply: "You don't have any custom trip requests yet.",
        quickReplies: ['Plan a custom trip', 'Browse packages'],
        links: [{ label: 'Create custom trip', url: '/custom-bookings/new' }],
        clearIntent: true,
      };
    }

    const withOffers = result.data.filter((b) => b.status === CustomBookingStatus.OFFER_RECEIVED);

    return {
      reply:
        `You have ${result.total} custom request(s)` +
        (withOffers.length ? ` — **${withOffers.length} have new offers!**` : '') +
        ':',
      cards: result.data.map(requestToCard),
      quickReplies: [
        ...(withOffers.length ? ['View offers'] : []),
        'Plan a custom trip',
        'Cancel a request',
      ],
      clearIntent: true,
    };
  }

  async handleViewOffers(message: string, state: ConvState): Promise<FlowResult> {
    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const bnMatch = message.match(/\bCPK-\d{8}-[A-Z0-9]+\b/i);

    // If a specific booking is referenced
    if (uuidMatch || bnMatch) {
      const bookingId = uuidMatch?.[0];
      if (bookingId) {
        return this.getOffersForBooking(bookingId, state);
      }
    }

    // Find bookings with OFFER_RECEIVED status
    const result = await this.customBookingService.findMine(state.userId!, {
      page: 1,
      limit: 10,
      status: CustomBookingStatus.OFFER_RECEIVED,
    });

    if (!result.data.length) {
      // Check all requests
      const all = await this.customBookingService.findMine(state.userId!, { page: 1, limit: 10 });
      if (!all.data.length) {
        return {
          reply: "You don't have any custom trip requests.",
          quickReplies: ['Plan a custom trip'],
          clearIntent: true,
        };
      }
      return {
        reply: 'None of your requests have offers yet. Here are your requests:',
        cards: all.data.map(requestToCard),
        clearIntent: true,
      };
    }

    if (result.data.length === 1) {
      return this.getOffersForBooking(result.data[0].id, state);
    }

    return {
      reply: `${result.data.length} of your requests have offers. Which one would you like to view?`,
      cards: result.data.map(requestToCard),
      quickReplies: result.data.map((b) => b.title.slice(0, 30)),
      updatedSlots: { ...state.slots, pendingViewOffers: true },
    };
  }

  private async getOffersForBooking(bookingId: string, state: ConvState): Promise<FlowResult> {
    let offers: DriverOfferEntity[];
    try {
      offers = await this.customBookingService.getOffers(bookingId, state.userId!, state.userRole!);
    } catch {
      return { reply: 'Booking not found or you do not have access.', clearIntent: true };
    }

    if (!offers.length) {
      return {
        reply: 'No offers on this request yet. Drivers will be notified.',
        links: [{ label: 'View request', url: `/custom-bookings/${bookingId}` }],
        clearIntent: true,
      };
    }

    const pending = offers.filter((o) => o.status === OfferStatus.PENDING);

    return {
      reply:
        `${offers.length} offer(s) on this request` +
        (pending.length ? ` — **${pending.length} pending your decision**` : '') +
        ':',
      cards: offers.map(offerToCard),
      quickReplies: pending.length ? ['Accept an offer', 'Reject an offer'] : ['My custom requests'],
      links: [{ label: 'View full details', url: `/custom-bookings/${bookingId}` }],
      clearIntent: true,
    };
  }
}
