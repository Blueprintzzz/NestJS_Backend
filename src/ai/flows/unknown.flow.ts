import { Injectable } from '@nestjs/common';
import { FlowResult } from './flow.types';

const GUEST_QUICK_REPLIES = [
  'Browse packages',
  'Explore destinations',
  'Check vehicle availability',
  'Send an inquiry',
];

const TOURIST_QUICK_REPLIES = [
  'Browse packages',
  'My bookings',
  'Check availability',
  'Plan a custom trip',
  'Send an inquiry',
];

const DRIVER_QUICK_REPLIES = [
  'Available requests',
  'My offers',
  'My vehicles',
];

const HELP_TEXT = `I can help you with:

🏝 **Browse** — packages, destinations, experiences, vehicles
📅 **Check availability** — find vehicles for your dates
📋 **Your bookings** — view status, balance, passengers
✈️ **Custom trip** — plan a personalized tour
💬 **Inquiries** — contact our team

Type anything to get started, or pick an option below.`;

@Injectable()
export class UnknownFlow {
  handle(userRole: string | null): FlowResult {
    const quickReplies =
      userRole === 'DRIVER'
        ? DRIVER_QUICK_REPLIES
        : userRole === 'TOURIST'
          ? TOURIST_QUICK_REPLIES
          : GUEST_QUICK_REPLIES;

    return {
      reply: HELP_TEXT,
      quickReplies,
      links: [
        { label: 'Browse packages', url: '/packages' },
        { label: 'Contact us', url: '/contact' },
      ],
      clearIntent: true,
    };
  }
}
