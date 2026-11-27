import { randomUUID } from 'crypto';
import { RedisService } from '../state/redis.service';
import { FlowName, PENDING_TTL, PendingAction, pendingKey } from '../state/conversation.state';
import { ConfirmCard } from './flow.types';

export async function createPending(
  redis: RedisService,
  userId: string,
  flow: FlowName,
  input: Record<string, unknown>,
  confirmCard: Omit<ConfirmCard, 'pendingId'>,
): Promise<ConfirmCard> {
  const pendingId = randomUUID();
  const idempotencyKey = randomUUID();

  const action: PendingAction = { userId, flow, input, idempotencyKey };
  await redis.set(pendingKey(pendingId), JSON.stringify(action), PENDING_TTL);

  return { ...confirmCard, pendingId };
}
