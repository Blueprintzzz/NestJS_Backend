export type CardType =
  | 'package'
  | 'destination'
  | 'experience'
  | 'vehicle'
  | 'driver'
  | 'offer'
  | 'booking'
  | 'request';

export interface ChatCard {
  type: CardType;
  id: string;
  title: string;
  subtitle?: string;
  price?: number;
  currency?: string;
  imageUrl?: string;
  meta?: Record<string, string>;
  link?: string;
}

export interface ConfirmCard {
  pendingId: string;
  title: string;
  rows: Array<{ label: string; value: string }>;
  total?: string;
}

export interface ChatLink {
  label: string;
  url: string;
}

export interface ClientAction {
  type: 'ADD_TO_CART';
  payload: object;
}

export interface FlowResult {
  reply: string;
  cards?: ChatCard[];
  confirm?: ConfirmCard;
  quickReplies?: string[];
  links?: ChatLink[];
  clientActions?: ClientAction[];
  done?: boolean;
  /** Updated slots to merge into ConvState */
  updatedSlots?: Record<string, unknown>;
  /** Next step index */
  nextStep?: number;
  /** Clear intent after this response */
  clearIntent?: boolean;
}
