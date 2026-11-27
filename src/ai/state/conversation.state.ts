export const CONV_TTL = 30 * 60;      // 30 min
export const PENDING_TTL = 10 * 60;   // 10 min

export function convKey(conversationId: string): string {
  return `ai:conv:${conversationId}`;
}

export function pendingKey(pendingId: string): string {
  return `ai:pending:${pendingId}`;
}

export function rateLimitKey(identifier: string): string {
  return `ai:rl:${identifier}`;
}

export interface ConvState {
  activeIntent: string | null;
  slots: Record<string, unknown>;
  step: number;
  userId: string | null;
  userRole: string | null;
}

export const FLOW_NAMES = [
  'SUBMIT_INQUIRY',
  'CANCEL_BOOKING',
  'CANCEL_CUSTOM_BOOKING',
  'BOOK_PACKAGE',
  'CUSTOM_TRIP',
  'ACCEPT_OFFER',
  'REJECT_OFFER',
  'ADD_PASSENGER',
  'SUBMIT_REVIEW',
  'SUBMIT_OFFER',
] as const;

export type FlowName = typeof FLOW_NAMES[number];

export function isFlowName(value: unknown): value is FlowName {
  return FLOW_NAMES.includes(value as FlowName);
}

export interface PendingAction {
  userId: string;
  flow: FlowName;
  input: Record<string, unknown>;
  idempotencyKey: string;
}

export function emptyState(userId: string | null, userRole: string | null): ConvState {
  return { activeIntent: null, slots: {}, step: 0, userId, userRole };
}
