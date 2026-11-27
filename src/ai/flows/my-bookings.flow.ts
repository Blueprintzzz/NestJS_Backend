import { Injectable } from '@nestjs/common';
import { BookingStatus } from '@prisma/client';
import { BookingService } from '../../modules/booking/services/booking.service';
import { BookingEntity } from '../../modules/booking/entities/booking.entity';
import { ConvState } from '../state/conversation.state';
import { ChatCard, FlowResult } from './flow.types';

const STATUS_EMOJI: Record<BookingStatus, string> = {
  PENDING: '🕐',
  CONFIRMED: '✅',
  CANCELLED: '❌',
  COMPLETED: '🏁',
};

function bookingToCard(b: BookingEntity): ChatCard {
  return {
    type: 'booking',
    id: b.id,
    title: `Booking #${b.bookingNumber}`,
    subtitle: `${STATUS_EMOJI[b.status]} ${b.status} · ${b.numberOfPassengers} pax`,
    price: Number(b.remainingAmount),
    currency: 'USD',
    meta: {
      start: b.startDate.toISOString().slice(0, 10),
      end: b.endDate.toISOString().slice(0, 10),
      payment: b.paymentStatus,
      total: String(Number(b.totalCost)),
    },
    link: `/bookings/${b.id}`,
  };
}

@Injectable()
export class MyBookingsFlow {
  constructor(private readonly bookingService: BookingService) {}

  async handleMyBookings(state: ConvState): Promise<FlowResult> {
    const result = await this.bookingService.getUserBookings(state.userId!, { page: 1, limit: 10 });

    if (!result.data.length) {
      return {
        reply: "You don't have any bookings yet.",
        quickReplies: ['Browse packages', 'Plan a custom trip'],
        links: [{ label: 'Browse packages', url: '/packages' }],
        clearIntent: true,
      };
    }

    return {
      reply: `You have ${result.total} booking(s):`,
      cards: result.data.map(bookingToCard),
      quickReplies: ['Check booking status', 'Balance due', 'Cancel a booking'],
      clearIntent: true,
    };
  }

  async handleBookingStatus(message: string, state: ConvState): Promise<FlowResult> {
    // Try to find a booking number (format BK-YYYYMMDD-XXXXX) or UUID in message
    const bnMatch = message.match(/\bBK-\d{8}-[A-Z0-9]+\b/i);
    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    let booking: BookingEntity | null = null;

    if (bnMatch) {
      try {
        booking = await (this.bookingService as any).repo.findByBookingNumber(bnMatch[0].toUpperCase());
      } catch { /* not found */ }
    } else if (uuidMatch) {
      try {
        booking = await this.bookingService.getBookingById(uuidMatch[0]);
      } catch { /* not found */ }
    }

    // If no identifier in message, list their bookings and ask
    if (!booking) {
      const result = await this.bookingService.getUserBookings(state.userId!, { page: 1, limit: 5 });
      if (!result.data.length) {
        return {
          reply: "You don't have any bookings.",
          quickReplies: ['Browse packages'],
          clearIntent: true,
        };
      }
      return {
        reply: 'Which booking would you like to check? Here are your recent bookings:',
        cards: result.data.map(bookingToCard),
        quickReplies: result.data.map((b) => `#${b.bookingNumber}`),
        updatedSlots: state.slots,
      };
    }

    // Ownership check
    if (booking.userId !== state.userId) {
      return { reply: 'Booking not found.', clearIntent: true };
    }

    const emoji = STATUS_EMOJI[booking.status];
    const reply =
      `Booking **#${booking.bookingNumber}**\n` +
      `${emoji} Status: ${booking.status}\n` +
      `💳 Payment: ${booking.paymentStatus}\n` +
      `📅 ${booking.startDate.toISOString().slice(0, 10)} → ${booking.endDate.toISOString().slice(0, 10)}\n` +
      `👥 Passengers: ${booking.numberOfPassengers}\n` +
      `💰 Total: $${Number(booking.totalCost)} · Remaining: $${Number(booking.remainingAmount)}`;

    return {
      reply,
      cards: [bookingToCard(booking)],
      quickReplies: ['Balance due', 'Cancel booking', 'My bookings'],
      links: [{ label: 'View booking', url: `/bookings/${booking.id}` }],
      clearIntent: true,
    };
  }

  async handleBalanceDue(message: string, state: ConvState): Promise<FlowResult> {
    const bnMatch = message.match(/\bBK-\d{8}-[A-Z0-9]+\b/i);
    const uuidMatch = message.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    let booking: BookingEntity | null = null;

    if (bnMatch) {
      try {
        booking = await (this.bookingService as any).repo.findByBookingNumber(bnMatch[0].toUpperCase());
      } catch { /* not found */ }
    } else if (uuidMatch) {
      try {
        booking = await this.bookingService.getBookingById(uuidMatch[0]);
      } catch { /* not found */ }
    }

    if (!booking) {
      // Show all bookings with outstanding balance
      const result = await this.bookingService.getUserBookings(state.userId!, { page: 1, limit: 10 });
      const unpaid = result.data.filter((b) => Number(b.remainingAmount) > 0);

      if (!unpaid.length) {
        return {
          reply: '🎉 All your bookings are fully paid!',
          quickReplies: ['My bookings', 'Browse packages'],
          clearIntent: true,
        };
      }

      return {
        reply: `You have ${unpaid.length} booking(s) with outstanding balance:`,
        cards: unpaid.map(bookingToCard),
        links: unpaid.map((b) => ({ label: `Pay #${b.bookingNumber}`, url: `/bookings/${b.id}/payment` })),
        clearIntent: true,
      };
    }

    if (booking.userId !== state.userId) {
      return { reply: 'Booking not found.', clearIntent: true };
    }

    const remaining = Number(booking.remainingAmount);
    if (remaining <= 0) {
      return {
        reply: `Booking **#${booking.bookingNumber}** is fully paid. ✅`,
        clearIntent: true,
      };
    }

    return {
      reply: `Booking **#${booking.bookingNumber}**\n💰 Total: $${Number(booking.totalCost)}\n✅ Paid: $${Number(booking.advancePayment) || 0}\n⏳ Remaining: **$${remaining}**`,
      links: [{ label: 'Make payment', url: `/bookings/${booking.id}/payment` }],
      quickReplies: ['My bookings', 'Cancel booking'],
      clearIntent: true,
    };
  }
}
