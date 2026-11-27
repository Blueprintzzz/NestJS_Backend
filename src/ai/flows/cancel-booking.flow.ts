import { Injectable, Logger } from '@nestjs/common';
import { CustomBookingStatus } from '@prisma/client';
import { BookingService } from '../../modules/booking/services/booking.service';
import { CustomBookingService } from '../../modules/custom-bookings/services/custom-booking.service';
import { RedisService } from '../state/redis.service';
import { ConvState } from '../state/conversation.state';
import { FlowResult } from './flow.types';
import { createPending } from './pending.helper';

@Injectable()
export class CancelBookingFlow {
  private readonly logger = new Logger(CancelBookingFlow.name);

  constructor(
    private readonly bookingService: BookingService,
    private readonly customBookingService: CustomBookingService,
    private readonly redis: RedisService,
  ) {}

  async handle(message: string, state: ConvState): Promise<FlowResult> {
    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const bnMatch = message.match(/\b(BK|CPK)-\d{8}-[A-Z0-9]+\b/i);
    const slots = { ...state.slots } as any;

    // Resolve booking from message
    if (uuidMatch && !slots.bookingId) slots.bookingId = uuidMatch[0];
    if (bnMatch && !slots.bookingNumber) slots.bookingNumber = bnMatch[0].toUpperCase();

    if (!slots.bookingId && !slots.bookingNumber) {
      // Show their cancellable bookings
      const [pkgResult, customResult] = await Promise.all([
        this.bookingService.getUserBookings(state.userId!, { page: 1, limit: 5 }),
        this.customBookingService.findMine(state.userId!, { page: 1, limit: 5 }),
      ]);

      const cancellablePkg = pkgResult.data.filter(
        (b) => b.status !== 'CANCELLED' && b.status !== 'COMPLETED',
      );
      const cancellableCustom = customResult.data.filter(
        (b) => b.status === CustomBookingStatus.PENDING || b.status === CustomBookingStatus.OFFER_RECEIVED,
      );

      if (!cancellablePkg.length && !cancellableCustom.length) {
        return {
          reply: 'You have no bookings that can be cancelled.',
          quickReplies: ['My bookings', 'My custom requests'],
          clearIntent: true,
        };
      }

      const cards = [
        ...cancellablePkg.map((b) => ({
          type: 'booking' as const,
          id: b.id,
          title: `#${b.bookingNumber}`,
          subtitle: `Package booking · ${b.status}`,
          meta: { start: b.startDate.toISOString().slice(0, 10) },
          link: `/bookings/${b.id}`,
        })),
        ...cancellableCustom.map((b) => ({
          type: 'request' as const,
          id: b.id,
          title: b.title,
          subtitle: `Custom trip · ${b.status}`,
          meta: { start: b.startDate.toISOString().slice(0, 10) },
          link: `/custom-bookings/${b.id}`,
        })),
      ];

      return {
        reply: 'Which booking would you like to cancel?',
        cards,
        quickReplies: cards.map((c) => c.title.slice(0, 30)),
        updatedSlots: slots,
        nextStep: 1,
      };
    }

    // Resolve the booking
    const id = slots.bookingId;
    const isCustom = slots.bookingNumber?.startsWith('CPK') || slots.isCustom;

    if (isCustom) {
      return this.confirmCancelCustom(id ?? slots.bookingNumber, state, slots);
    }
    return this.confirmCancelPackage(id, state, slots);
  }

  private async confirmCancelPackage(id: string, state: ConvState, slots: any): Promise<FlowResult> {
    let booking: any;
    try {
      booking = await this.bookingService.getBookingById(id);
    } catch {
      return { reply: 'Booking not found.', clearIntent: true };
    }

    if (booking.userId !== state.userId) {
      return { reply: 'You can only cancel your own bookings.', clearIntent: true };
    }
    if (booking.status === 'CANCELLED') {
      return { reply: 'This booking is already cancelled.', clearIntent: true };
    }
    if (booking.status === 'COMPLETED') {
      return { reply: 'Completed bookings cannot be cancelled.', clearIntent: true };
    }

    const confirm = await createPending(
      this.redis,
      state.userId!,
      'CANCEL_BOOKING',
      { bookingId: id, type: 'package' },
      {
        title: 'Cancel Booking',
        rows: [
          { label: 'Booking', value: `#${booking.bookingNumber}` },
          { label: 'Status', value: booking.status },
          { label: 'Dates', value: `${booking.startDate.toISOString().slice(0, 10)} → ${booking.endDate.toISOString().slice(0, 10)}` },
          { label: 'Total', value: `$${Number(booking.totalCost)}` },
        ],
      },
    );

    return {
      reply: '⚠️ Are you sure you want to cancel this booking? This cannot be undone.',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  private async confirmCancelCustom(id: string, state: ConvState, slots: any): Promise<FlowResult> {
    let booking: any;
    try {
      booking = await this.customBookingService.findById(id, state.userId!, state.userRole!);
    } catch {
      return { reply: 'Custom booking not found.', clearIntent: true };
    }

    if (booking.status === CustomBookingStatus.CANCELLED) {
      return { reply: 'This request is already cancelled.', clearIntent: true };
    }
    if (!['PENDING', 'OFFER_RECEIVED'].includes(booking.status)) {
      return {
        reply: `Cannot cancel a custom booking with status ${booking.status}.`,
        links: [{ label: 'View request', url: `/custom-bookings/${id}` }],
        clearIntent: true,
      };
    }

    const confirm = await createPending(
      this.redis,
      state.userId!,
      'CANCEL_CUSTOM_BOOKING',
      { bookingId: id, type: 'custom' },
      {
        title: 'Cancel Custom Trip Request',
        rows: [
          { label: 'Request', value: booking.title },
          { label: 'Status', value: booking.status },
          { label: 'Dates', value: `${booking.startDate.toISOString().slice(0, 10)} → ${booking.endDate.toISOString().slice(0, 10)}` },
        ],
      },
    );

    return {
      reply: '⚠️ Are you sure you want to cancel this custom trip request?',
      confirm,
      quickReplies: ['Confirm', 'Cancel'],
      updatedSlots: slots,
    };
  }

  async execute(input: Record<string, unknown>, userId: string, userRole: string): Promise<FlowResult> {
    const { bookingId, type } = input as { bookingId: string; type: string };
    try {
      if (type === 'custom') {
        await this.customBookingService.updateStatus(
          bookingId,
          { status: CustomBookingStatus.CANCELLED },
          userId,
          userRole,
        );
        this.logger.log(`Custom booking cancelled: id=${bookingId} userId=${userId}`);
        return {
          reply: '✅ Your custom trip request has been cancelled.',
          links: [{ label: 'My requests', url: '/custom-bookings' }],
          done: true,
          clearIntent: true,
        };
      } else {
        await this.bookingService.cancelBooking(bookingId);
        this.logger.log(`Package booking cancelled: id=${bookingId} userId=${userId}`);
        return {
          reply: '✅ Your booking has been cancelled.',
          links: [{ label: 'My bookings', url: '/bookings' }],
          done: true,
          clearIntent: true,
        };
      }
    } catch (err: any) {
      this.logger.error(`Cancel failed: ${err.message}`);
      return {
        reply: `Could not cancel: ${err.message}`,
        links: [{ label: 'Go to bookings', url: '/bookings' }],
        clearIntent: true,
      };
    }
  }
}
