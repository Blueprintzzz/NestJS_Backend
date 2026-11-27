import { IsIn, IsObject, IsOptional, IsString, IsUUID } from 'class-validator';
import { ChatCard, ChatLink, ClientAction, ConfirmCard } from '../flows/flow.types';

export class ChatActionDto {
  @IsIn(['confirm', 'cancel', 'quick_reply'])
  type: 'confirm' | 'cancel' | 'quick_reply';

  @IsOptional()
  @IsUUID()
  pendingId?: string;

  @IsOptional()
  @IsString()
  value?: string;
}

export class ChatRequestDto {
  @IsOptional()
  @IsString()
  conversationId?: string;

  @IsOptional()
  @IsString()
  message?: string;

  @IsOptional()
  @IsObject()
  action?: ChatActionDto;
}

export class ChatResponseDto {
  conversationId: string;
  reply: string;
  cards?: ChatCard[];
  confirm?: ConfirmCard;
  quickReplies?: string[];
  links?: ChatLink[];
  clientActions?: ClientAction[];
  done?: boolean;
}
