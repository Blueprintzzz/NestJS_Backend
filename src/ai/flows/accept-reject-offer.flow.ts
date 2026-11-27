import { Injectable, Logger } from '@nestjs/common';
import { OfferStatus } from '@prisma/client';
import { CustomBookingService } from '../../modules/custom-bookings/services/custom-booking.service';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

@Injectable()
export class AcceptRejectOfferFlow {
  private readonly logger = new Logger(AcceptRejectOfferFlow.name);

  constructor(
    private readonly customBookingService: CustomBookingService,
    private readonly redis: RedisService,
  ) {}

  async handleAccept(message: string, state: ConvState): Promise<FlowResult> {
    return this.handleDecision(message, state, 'accept');
  }

  async handleReject(message: string, state: ConvState): Promise<FlowResult> {
    return this.handleDecision(message, state, 'reject');
  }

  private async handleDecision(message: string, state: ConvState, action: 'accept' | 'reject'): Promise<FlowResult> {
    const slots = { ...state.slots } as any;
    const uuids = [...message.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map(m => m[0]);

    if (uuids[0] && !slots.offerId) slots.offerId = uuids[0];
    if (uuids[1] && !slots.bookingId) slots.bookingId = uuids[1];

    // If we have an offerId but no bookingId, try to find the booking
    if (slots.offerId && !slots.bookingId) {
      const myRequests = await this.customBookingService.findMine(state.userId!, { page: 1, limit: 20 });
      for (const req of myRequests.data) {
        const offers = await this.customBookingService.getOffers(req.id, state.userId!, state.userRole!);
        if (offers.some((o) => o.id === slots.offerId)) {
          slots.bookingId = req.id;
          break;
        }
      }
    }

    // No IDs — show requests with pending offers
    if (!slots.bookingId) {
      const result = await this.customBookingService.findMine(state.userId!, {
        page: 1,
        limit: 10,
        status: 'OFFER_RECEIVED' as any,
      });

      if (!result.data.length) {
        return {
          reply: 'You have no requests with pending offers.',
          quickReplies: ['My custom requests'],
          clearIntent: true,
        };
      }

      return {
        reply: `Which request's offer would you like to ${action}?`,
        cards: result.data.map((b) => ({
          type: 'request' as const,
          id: b.id,
          title: b.title,
          subtitle: `${b.status} · ${b.offers?.length ?? 0} offer(s)`,
          link: `/custom-bookings/${b.id}`,
        })),
        updatedSlots: slots,
        nextStep: 1,
      };
    }

    // Load offers for the booking
    let offers: any[];
    try {
      offers = await this.customBookingService.getOffers(slots.bookingId, state.userId!, state.userRole!);
    } catch {
      return { reply: 'Booking not found or access denied.', clearIntent: true };
    }

    const pendingOffers = offers.filter((o) => o.status === OfferStatus.PENDING);

    if (!slots.offerId) {
      if (!pendingOffers.length) {
        return { reply: 'No pending offers on this request.', clearIntent: true };
      }
      if (pendingOffers.length === 1) {
        slots.offerId = pendingOffers[0].id;
      } else {
        return {
          reply: `Which offer would you like to ${action}?`,
          cards: pendingOffers.map((o) => ({
            type: 'offer' as const,
            id: o.id,
            title: `$${Number(o.price)}`,
            subtitle: `Valid until ${o.validUntil.toISOString().slice(0, 10)}`,
            price: Number(o.price),
            currency: 'USD',
            meta: { message: o.message ?? '', eta: o.eta ?? '' },
          })),
          updatedSlots: slots,
          nextStep: 2,
        };
      }
    }

    const offer = offers.find((o) => o.id === slots.offerId);
    if (!offer) return { reply: 'Offer not found.', clearIntent: true };
    if (offer.status !== OfferStatus.PENDING) {
      return { reply: `This offer is already ${offer.status.toLowerCase()}.`, clearIntent: true };
    }

    const verb = action === 'accept' ? 'Accept' : 'Reject';
    const confirm = await createPending(
      this.redis,
      state.userId!,
      action === 'accept' ? 'ACCEPT_OFFER' : 'REJECT_OFFER',
      { bookingId: slots.bookingId, offerId: slots.offerId },
      {
        title: `${verb} Offer`,
        rows: [
          { label: 'Price', value: `$${Number(offer.price)}` },
          { label: 'Valid until', value: offer.validUntil.toISOString().slice(0, 10) },
          ...(offer.message ? [{ label: 'Driver note', value: offer.message.slice(0, 80) }] : []),
          ...(offer.eta ? [{ label: 'ETA', value: offer.eta }] : []),
        ],
      },
    );

    return {
      reply: `Please confirm: ${verb.toLowerCase()} this offer for **$${Number(offer.price)}**?`,
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async executeAccept(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      await this.customBookingService.acceptOffer(
        input.bookingId as string,
        input.offerId as string,
        userId,
      );
      this.logger.log(`Offer accepted: offerId=${input.offerId} userId=${userId}`);
      return {
        reply: '✅ Offer accepted! Your custom trip is now confirmed. The driver will be in touch.',
        links: [{ label: 'View booking', url: `/custom-bookings/${input.bookingId}` }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Accept offer failed: ${err.message}`);
      return {
        reply: `Could not accept offer: ${err.message}`,
        links: [{ label: 'View request', url: `/custom-bookings/${input.bookingId}` }],
        clearIntent: true,
      };
    }
  }

  async executeReject(input: Record<string, unknown>, userId: string): Promise<FlowResult> {
    try {
      await this.customBookingService.rejectOffer(
        input.bookingId as string,
        input.offerId as string,
        userId,
      );
      this.logger.log(`Offer rejected: offerId=${input.offerId} userId=${userId}`);
      return {
        reply: '✅ Offer rejected. Other drivers can still submit offers.',
        links: [{ label: 'View request', url: `/custom-bookings/${input.bookingId}` }],
        done: true,
        clearIntent: true,
      };
    } catch (err: any) {
      this.logger.error(`Reject offer failed: ${err.message}`);
      return {
        reply: `Could not reject offer: ${err.message}`,
        clearIntent: true,
      };
    }
  }
}
