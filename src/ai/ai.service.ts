import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Intent } from './intent/intent.enum';
import { IntentRouterService } from './intent/intent-router.service';
import { FindPackagesFlow } from './flows/find-packages.flow';
import { ExploreFlow } from './flows/explore.flow';
import { CheckAvailabilityFlow } from './flows/check-availability.flow';
import { UnknownFlow } from './flows/unknown.flow';
import { MyBookingsFlow } from './flows/my-bookings.flow';
import { MyCustomRequestsFlow } from './flows/my-custom-requests.flow';
import { DriverRequestsFlow } from './flows/driver-requests.flow';
import { SubmitInquiryFlow } from './flows/submit-inquiry.flow';
import { CancelBookingFlow } from './flows/cancel-booking.flow';
import { BookPackageFlow } from './flows/book-package.flow';
import { CustomTripFlow } from './flows/custom-trip.flow';
import { AcceptRejectOfferFlow } from './flows/accept-reject-offer.flow';
import { AddPassengerFlow } from './flows/add-passenger.flow';
import { SubmitReviewFlow } from './flows/submit-review.flow';
import { SubmitOfferFlow } from './flows/submit-offer.flow';
import { FlowResult } from './flows/flow.types';
import { RedisService } from './state/redis.service';
import {
  CONV_TTL,
  PENDING_TTL,
  ConvState,
  PendingAction,
  FlowName,
  isFlowName,
  convKey,
  emptyState,
  pendingKey,
  rateLimitKey,
} from './state/conversation.state';
import { ChatRequestDto, ChatResponseDto } from './dto/chat.dto';

const RESET_PATTERN = /^(cancel|start over|menu|reset|restart|back|stop)$/i;
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW = 60;

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly intentRouter: IntentRouterService,
    // Phase 1
    private readonly findPackagesFlow: FindPackagesFlow,
    private readonly exploreFlow: ExploreFlow,
    private readonly checkAvailabilityFlow: CheckAvailabilityFlow,
    private readonly unknownFlow: UnknownFlow,
    // Phase 2
    private readonly myBookingsFlow: MyBookingsFlow,
    private readonly myCustomRequestsFlow: MyCustomRequestsFlow,
    private readonly driverRequestsFlow: DriverRequestsFlow,
    // Phase 3
    private readonly submitInquiryFlow: SubmitInquiryFlow,
    private readonly cancelBookingFlow: CancelBookingFlow,
    private readonly bookPackageFlow: BookPackageFlow,
    private readonly customTripFlow: CustomTripFlow,
    private readonly acceptRejectOfferFlow: AcceptRejectOfferFlow,
    private readonly addPassengerFlow: AddPassengerFlow,
    private readonly submitReviewFlow: SubmitReviewFlow,
    private readonly submitOfferFlow: SubmitOfferFlow,
  ) {}

  // ─── Main entry point ────────────────────────────────────────────────────

  async handleChat(
    dto: ChatRequestDto,
    userId: string | null,
    userRole: string | null,
    clientIp: string,
  ): Promise<ChatResponseDto> {
    const conversationId = dto.conversationId ?? randomUUID();
    const tag = `[conv:${conversationId.slice(0, 8)}]`;

    this.logger.debug(`${tag} ► IN  userId=${userId ?? 'guest'} role=${userRole ?? 'none'} action=${dto.action?.type ?? 'message'}`);

    try {
      // Rate limit — Redis failure is non-fatal, allow through
      try {
        const rlKey = rateLimitKey(userId ?? clientIp);
        const count = await this.redis.incr(rlKey, RATE_LIMIT_WINDOW);
        this.logger.debug(`${tag} rate-limit count=${count}/${RATE_LIMIT_MAX}`);
        if (count > RATE_LIMIT_MAX) {
          this.logger.warn(`${tag} rate-limited userId=${userId ?? clientIp}`);
          return {
            conversationId,
            reply: 'Too many requests. Please wait a moment before trying again.',
            links: [{ label: 'Contact us', url: '/contact' }],
          };
        }
      } catch (err: any) {
        this.logger.warn(`${tag} rate-limit check failed (Redis down?): ${String(err.message).replace(/[\r\n]/g, '')}`);
      }

      // Load or init state — Redis failure falls back to fresh state
      let state: ConvState;
      try {
        const loaded = await this.loadState(conversationId);
        if (!loaded) {
          state = emptyState(userId, userRole);
          this.logger.debug(`${tag} state=new`);
        } else {
          state = loaded;
          if (userId) { state.userId = userId; state.userRole = userRole; }
          this.logger.debug(`${tag} state=resumed activeIntent=${state.activeIntent ?? 'none'} step=${state.step}`);
        }
      } catch (err: any) {
        this.logger.warn(`${tag} state load failed (Redis down?): ${String(err.message).replace(/[\r\n]/g, '')}`);
        state = emptyState(userId, userRole);
      }

      // Handle structured action (confirm / cancel / quick_reply)
      if (dto.action) {
        this.logger.debug(`${tag} dispatching action type=${dto.action.type}`);
        return this.handleAction(dto, state, conversationId, clientIp);
      }

      const message = (dto.message ?? '').trim();
      if (!message) {
        return { conversationId, reply: 'How can I help you?', quickReplies: ['Browse packages', 'My bookings', 'Help'] };
      }

      // Reset keywords
      if (RESET_PATTERN.test(message)) {
        this.logger.debug(`${tag} reset keyword detected`);
        await this.saveState(conversationId, emptyState(userId, userRole)).catch(() => {});
        const result = this.unknownFlow.handle(userRole);
        return this.toResponse(conversationId, result);
      }

      // Determine intent — continue active flow or classify fresh
      let intent: Intent;
      if (state.activeIntent && state.activeIntent !== Intent.UNKNOWN) {
        intent = state.activeIntent as Intent;
        this.logger.debug(`${tag} intent=continued:${intent}`);
      } else {
        this.logger.debug(`${tag} classifying intent...`);
        intent = await this.intentRouter.classify(message);
        this.logger.debug(`${tag} intent=classified:${intent}`);
      }

      // Execute flow
      let result: FlowResult;
      const flowStart = Date.now();
      try {
        result = await this.executeFlow(intent, message, state, userId, userRole, clientIp);
        this.logger.debug(`${tag} flow=${intent} ok (${Date.now() - flowStart}ms) clearIntent=${result.clearIntent ?? false}`);
      } catch (err: any) {
        this.logger.error(
          `${tag} flow=${String(intent).replace(/[\r\n]/g, '')} FAILED (${Date.now() - flowStart}ms)\n` +
          `  message: ${String(err.message).replace(/[\r\n]/g, '')}\n` +
          `  stack: ${String(err.stack ?? '').replace(/[\r\n]/g, ' ')}`,
        );
        result = {
          reply: 'I had trouble processing that. Please try again.',
          quickReplies: ['Browse packages', 'Help'],
          links: [{ label: 'Go to app', url: '/' }],
          clearIntent: true,
        };
      }

      // Persist updated state — non-fatal if Redis is down
      const newState: ConvState = {
        ...state,
        activeIntent: result.clearIntent ? null : intent,
        slots: result.updatedSlots ?? (result.clearIntent ? {} : state.slots),
        step: result.nextStep ?? (result.clearIntent ? 0 : state.step),
      };
      await this.saveState(conversationId, newState).catch(() => {});

      this.logger.debug(`${tag} ◄ OUT reply length=${result.reply.length} cards=${result.cards?.length ?? 0}`);
      return this.toResponse(conversationId, result);

    } catch (err: any) {
      // Top-level safety net — should never reach here in normal operation
      this.logger.error(
        `${tag} UNHANDLED ERROR\n` +
        `  message: ${String(err.message).replace(/[\r\n]/g, '')}\n` +
        `  stack: ${String(err.stack ?? '').replace(/[\r\n]/g, ' ')}`,
      );
      return {
        conversationId,
        reply: 'I ran into an unexpected error. Please try again in a moment.',
        quickReplies: ['Browse packages', 'Help'],
        links: [{ label: 'Go to app', url: '/' }],
      };
    }
  }

  // ─── Action handler ───────────────────────────────────────────────────────

  private async handleAction(
    dto: ChatRequestDto,
    state: ConvState,
    conversationId: string,
    clientIp: string,
  ): Promise<ChatResponseDto> {
    const { action } = dto;

    if (action!.type === 'cancel') {
      await this.saveState(conversationId, emptyState(state.userId, state.userRole));
      return {
        conversationId,
        reply: 'Action cancelled. How else can I help you?',
        quickReplies: ['Browse packages', 'Help'],
      };
    }

    if (action!.type === 'quick_reply') {
      return this.handleChat(
        { ...dto, action: undefined, message: action!.value ?? '' },
        state.userId,
        state.userRole,
        clientIp,
      );
    }

    if (action!.type === 'confirm' && action!.pendingId) {
      return this.executePending(action!.pendingId, state, conversationId);
    }

    return { conversationId, reply: 'Unknown action.' };
  }

  // ─── Pending action executor ──────────────────────────────────────────────

  private async executePending(
    pendingId: string,
    state: ConvState,
    conversationId: string,
  ): Promise<ChatResponseDto> {
    const raw = await this.redis.get(pendingKey(pendingId));
    if (!raw) {
      return {
        conversationId,
        reply: 'This action has expired (10 min limit). Please start over.',
        links: [{ label: 'Go to app', url: '/' }],
      };
    }

    const pending: PendingAction = JSON.parse(raw);

    // Ownership check — guest inquiries use 'guest' as userId
    if (pending.userId !== state.userId && pending.userId !== 'guest') {
      return { conversationId, reply: 'You are not authorized to confirm this action.' };
    }

    // Delete immediately — idempotent, won't run twice
    await this.redis.del(pendingKey(pendingId));

    this.logger.log(`Executing pending: flow=${pending.flow} userId=${pending.userId}`);

    let result: FlowResult;
    try {
      result = await this.dispatchExecute(pending);
    } catch (err: any) {
      this.logger.error(`Pending execute error [${pending.flow}]: ${String(err.message).replace(/[\r\n]/g, '')}`);
      result = {
        reply: `Action failed: ${err.message}`,
        links: [{ label: 'Go to app', url: '/' }],
        clearIntent: true,
      };
    }

    // Clear conversation state after successful write
    if (result.done) {
      await this.saveState(conversationId, emptyState(state.userId, state.userRole));
    }

    return this.toResponse(conversationId, result);
  }

  private async dispatchExecute(pending: PendingAction): Promise<FlowResult> {
    const { input, userId } = pending;
    const flow: FlowName = isFlowName(pending.flow)
      ? pending.flow
      : (() => { throw new Error('Invalid flow name in pending action'); })();
    const userRole = 'TOURIST'; // executors use service-level auth, role only needed for cancel

    switch (flow) {
      case 'SUBMIT_INQUIRY':
        return this.submitInquiryFlow.execute(input);

      case 'CANCEL_BOOKING':
      case 'CANCEL_CUSTOM_BOOKING':
        return this.cancelBookingFlow.execute(input, userId, userRole);

      case 'BOOK_PACKAGE':
        return this.bookPackageFlow.execute(input, userId);

      case 'CUSTOM_TRIP':
        return this.customTripFlow.execute(input, userId);

      case 'ACCEPT_OFFER':
        return this.acceptRejectOfferFlow.executeAccept(input, userId);

      case 'REJECT_OFFER':
        return this.acceptRejectOfferFlow.executeReject(input, userId);

      case 'ADD_PASSENGER':
        return this.addPassengerFlow.execute(input, userId);

      case 'SUBMIT_REVIEW':
        return this.submitReviewFlow.execute(input, userId);

      case 'SUBMIT_OFFER':
        return this.submitOfferFlow.execute(input, userId);

      default:
        return { reply: `Unknown flow: ${flow}`, clearIntent: true };
    }
  }

  // ─── Flow router ─────────────────────────────────────────────────────────

  private async executeFlow(
    intent: Intent,
    message: string,
    state: ConvState,
    userId: string | null,
    userRole: string | null,
    clientIp: string,
  ): Promise<FlowResult> {
    // Auth gate
    const authRequired: Intent[] = [
      Intent.MY_BOOKINGS, Intent.BOOKING_STATUS, Intent.BALANCE_DUE,
      Intent.MY_CUSTOM_REQUESTS, Intent.VIEW_OFFERS,
      Intent.AVAILABLE_REQUESTS, Intent.MY_OFFERS,
      Intent.BOOK_PACKAGE, Intent.CUSTOM_TRIP,
      Intent.ACCEPT_OFFER, Intent.REJECT_OFFER,
      Intent.CANCEL_BOOKING, Intent.ADD_PASSENGER,
      Intent.SUBMIT_REVIEW, Intent.SUBMIT_OFFER,
    ];

    if (authRequired.includes(intent) && !userId) {
      return {
        reply: 'You need to be logged in to do that.',
        links: [{ label: 'Log in', url: '/login' }],
        quickReplies: ['Browse packages', 'Send an inquiry'],
        clearIntent: true,
      };
    }

    // Driver-only gate
    const driverOnly: Intent[] = [Intent.AVAILABLE_REQUESTS, Intent.MY_OFFERS, Intent.SUBMIT_OFFER];
    if (driverOnly.includes(intent) && userRole !== 'DRIVER') {
      return { reply: 'This feature is only available for drivers.', clearIntent: true };
    }

    // Tourist-only gate
    const touristOnly: Intent[] = [
      Intent.BOOK_PACKAGE, Intent.CUSTOM_TRIP,
      Intent.ACCEPT_OFFER, Intent.REJECT_OFFER,
      Intent.CANCEL_BOOKING, Intent.ADD_PASSENGER,
      Intent.SUBMIT_REVIEW,
    ];
    if (touristOnly.includes(intent) && userRole === 'DRIVER') {
      return {
        reply: 'This feature is for tourists. Use the app to manage your driver account.',
        links: [{ label: 'Go to app', url: '/' }],
        clearIntent: true,
      };
    }

    switch (intent) {
      // Phase 1
      case Intent.FIND_PACKAGES:
        return this.findPackagesFlow.handle(message, state);
      case Intent.EXPLORE:
        return this.exploreFlow.handle(message, state);
      case Intent.CHECK_AVAILABILITY:
        return this.checkAvailabilityFlow.handle(message, state);

      // Phase 2
      case Intent.MY_BOOKINGS:
        return this.myBookingsFlow.handleMyBookings(state);
      case Intent.BOOKING_STATUS:
        return this.myBookingsFlow.handleBookingStatus(message, state);
      case Intent.BALANCE_DUE:
        return this.myBookingsFlow.handleBalanceDue(message, state);
      case Intent.MY_CUSTOM_REQUESTS:
        return this.myCustomRequestsFlow.handleMyRequests(state);
      case Intent.VIEW_OFFERS:
        return this.myCustomRequestsFlow.handleViewOffers(message, state);
      case Intent.AVAILABLE_REQUESTS:
        return this.driverRequestsFlow.handleAvailableRequests(state);
      case Intent.MY_OFFERS:
        return this.driverRequestsFlow.handleMyOffers(state);

      // Phase 3
      case Intent.SUBMIT_INQUIRY:
        return this.submitInquiryFlow.handle(message, state, clientIp);
      case Intent.CANCEL_BOOKING:
        return this.cancelBookingFlow.handle(message, state);
      case Intent.BOOK_PACKAGE:
        return this.bookPackageFlow.handle(message, state);
      case Intent.CUSTOM_TRIP:
        return this.customTripFlow.handle(message, state);
      case Intent.ACCEPT_OFFER:
        return this.acceptRejectOfferFlow.handleAccept(message, state);
      case Intent.REJECT_OFFER:
        return this.acceptRejectOfferFlow.handleReject(message, state);
      case Intent.ADD_PASSENGER:
        return this.addPassengerFlow.handle(message, state);
      case Intent.SUBMIT_REVIEW:
        return this.submitReviewFlow.handle(message, state);
      case Intent.SUBMIT_OFFER:
        return this.submitOfferFlow.handle(message, state);

      default:
        return this.unknownFlow.handle(userRole);
    }
  }

  // ─── State helpers ────────────────────────────────────────────────────────

  private async loadState(conversationId: string): Promise<ConvState | null> {
    const raw = await this.redis.get(convKey(conversationId));
    if (!raw) return null;
    try { return JSON.parse(raw) as ConvState; } catch { return null; }
  }

  private async saveState(conversationId: string, state: ConvState): Promise<void> {
    await this.redis.set(convKey(conversationId), JSON.stringify(state), CONV_TTL);
  }

  // ─── Response builder ─────────────────────────────────────────────────────

  private toResponse(conversationId: string, result: FlowResult): ChatResponseDto {
    const res: ChatResponseDto = { conversationId, reply: result.reply };
    if (result.cards?.length) res.cards = result.cards;
    if (result.confirm) res.confirm = result.confirm;
    if (result.quickReplies?.length) res.quickReplies = result.quickReplies;
    if (result.links?.length) res.links = result.links;
    if (result.clientActions?.length) res.clientActions = result.clientActions;
    if (result.done !== undefined) res.done = result.done;
    return res;
  }

  /** Legacy single-message entry point — backward compat */
  async chat(message: string): Promise<string> {
    const result = await this.handleChat({ message }, null, null, 'legacy');
    return result.reply;
  }
}
