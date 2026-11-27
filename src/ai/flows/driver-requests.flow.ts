import { Injectable } from '@nestjs/common';
import { CustomBookingStatus, OfferStatus } from '@prisma/client';
import { CustomBookingService } from '../../modules/custom-bookings/services/custom-booking.service';
import { CustomBookingEntity, DriverOfferEntity } from '../../modules/custom-bookings/entities/custom-booking.entity';
import { ConvState } from '../state/conversation.state';
import { ChatCard, FlowResult } from './flow.types';

function requestToCard(b: CustomBookingEntity): ChatCard {
  return {
    type: 'request',
    id: b.id,
    title: b.title,
    subtitle: `${b.numberOfPeople} people · ${b.requestedVehicleType}`,
    meta: {
      start: b.startDate.toISOString().slice(0, 10),
      end: b.endDate.toISOString().slice(0, 10),
      pickup: b.pickupLocation,
      dropoff: b.dropoffLocation,
      budget: b.budget ? `$${Number(b.budget)}` : 'Open',
    },
    link: `/custom-bookings/${b.id}`,
  };
}

function offerToCard(b: CustomBookingEntity): ChatCard {
  const myOffer = b.offers?.[0];
  return {
    type: 'request',
    id: b.id,
    title: b.title,
    subtitle: myOffer
      ? `My offer: $${Number(myOffer.price)} · ${myOffer.status}`
      : b.status,
    meta: {
      start: b.startDate.toISOString().slice(0, 10),
      end: b.endDate.toISOString().slice(0, 10),
      bookingStatus: b.status,
    },
    link: `/custom-bookings/${b.id}`,
  };
}

@Injectable()
export class DriverRequestsFlow {
  constructor(private readonly customBookingService: CustomBookingService) {}

  async handleAvailableRequests(state: ConvState): Promise<FlowResult> {
    const result = await this.customBookingService.getAvailableForDriver(state.userId!, {
      page: 1,
      limit: 10,
    });

    if (!result.data.length) {
      return {
        reply: 'No open custom booking requests match your vehicle types right now. Check back later.',
        quickReplies: ['My offers', 'My vehicles'],
        links: [{ label: 'Browse requests', url: '/custom-bookings' }],
        clearIntent: true,
      };
    }

    return {
      reply: `${result.total} open request(s) matching your vehicles:`,
      cards: result.data.map(requestToCard),
      quickReplies: ['Submit an offer', 'My offers'],
      clearIntent: true,
    };
  }

  async handleMyOffers(state: ConvState): Promise<FlowResult> {
    const result = await this.customBookingService.getMyOffers(state.userId!, {
      page: 1,
      limit: 10,
    });

    if (!result.data.length) {
      return {
        reply: "You haven't submitted any offers yet.",
        quickReplies: ['Available requests', 'Submit an offer'],
        links: [{ label: 'Browse requests', url: '/custom-bookings' }],
        clearIntent: true,
      };
    }

    // Summarise by offer status
    const accepted = result.data.filter((b) =>
      b.offers?.some((o: DriverOfferEntity) => o.status === OfferStatus.ACCEPTED),
    );
    const pending = result.data.filter((b) =>
      b.offers?.some((o: DriverOfferEntity) => o.status === OfferStatus.PENDING),
    );

    let summary = `You have ${result.total} offer(s) submitted.`;
    if (accepted.length) summary += ` **${accepted.length} accepted** 🎉`;
    if (pending.length) summary += ` · ${pending.length} pending`;

    return {
      reply: summary,
      cards: result.data.map(offerToCard),
      quickReplies: ['Available requests', 'Submit an offer'],
      clearIntent: true,
    };
  }
}
