import type { SearchProfile } from '../../domain/profile';
import type { StructuredLlm, StructuredLlmRequest } from '../../domain/llm';
import type { SearchIntentSchema } from './natural';

export interface BotUxActor {
  readonly ownerUserId: number;
  readonly chatId: number;
}

export interface SearchOverview {
  active: number;
}
export interface TripFacts {
  found: number;
  indicative: number;
  familyMinima: string[];
  sourceMinima: string[];
}

export interface ProfileSettings {
  readonly name: string;
  readonly enabled: boolean;
  /** Allows exceptional deals to bypass the normal delivery schedule. */
  readonly instantExceptionalDeals: boolean;
  readonly profile: SearchProfile;
}

export interface SavedProfile extends ProfileSettings {
  /** Opaque optimistic concurrency token, changed on every write. */
  readonly revision: string;
}

export interface BotUxSource {
  readonly id: string;
  readonly revision: string;
  readonly locator: string;
  readonly enabled: boolean;
}

export type OfferView = 'recent' | 'best' | 'cheapest' | 'history' | 'favorites' | 'hidden';
export type OfferDisposition = 'favorite' | 'unfavorite' | 'dismiss' | 'restore';
export type OfferAction = 'open' | 'favorite' | 'details' | 'compare' | 'dismiss';
export type OfferActionCallbacks = Readonly<Partial<Record<OfferAction, string>>>;

export interface OfferCard {
  /** Opaque reference identifying the exact offer or version shown. */
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly link?: string;
  readonly favorite?: boolean;
  readonly hidden?: boolean;
  readonly unavailable?: boolean;
  readonly indicative?: boolean;
}

export interface OfferCards<Projection> {
  list(actor: BotUxActor, view: OfferView, page: PageRequest): Promise<Page<Projection>>;
  get(actor: BotUxActor, id: string): Promise<Projection | null>;
  compare(actor: BotUxActor, ids: readonly string[]): Promise<string>;
  explain(actor: BotUxActor, id: string): Promise<string>;
  render(projection: Projection): OfferCard;
}

export interface PageRequest {
  readonly limit: number;
  readonly cursor?: string;
  readonly profileId?: string;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

export type ManualImport = { readonly kind: 'text' | 'link'; readonly value: string };
export interface ManualImportPreview {
  readonly fields: readonly { readonly label: string; readonly value: string }[];
  readonly gaps: readonly string[];
}

export type BotUxMutation =
  | { readonly kind: 'save-profile'; readonly value: ProfileSettings; readonly expectedRevision: string | null }
  | { readonly kind: 'delete-profile'; readonly id: string; readonly expectedRevision: string }
  | { readonly kind: 'add-source'; readonly locator: string }
  | { readonly kind: 'set-source-enabled'; readonly id: string; readonly enabled: boolean; readonly expectedRevision: string }
  | { readonly kind: 'remove-source'; readonly id: string; readonly expectedRevision: string }
  | { readonly kind: 'manual-import'; readonly input: ManualImport; readonly revisionKey?: string }
  | { readonly kind: 'offer-disposition'; readonly id: string; readonly disposition: OfferDisposition };

export type MutationResult =
  | { readonly status: 'applied'; readonly message?: string }
  | { readonly status: 'conflict' | 'rejected' };

export interface SearchIntentReservation {
  readonly purpose: Extract<StructuredLlmRequest['purpose'], { caller: 'F' }>;
  readonly input: string;
  readonly maxInputTokens: 512;
  readonly maxOutputTokens: 384;
  readonly schema: typeof SearchIntentSchema;
  readonly signal: AbortSignal;
}

export interface BotUxLlm {
  readonly provider: StructuredLlm;
  reserve(request: SearchIntentReservation): Promise<string | null>;
}

export interface BotUxPorts<Projection = OfferCard> {
  readonly authorization: {
    ownerUserId(): number | null;
    configuredChatId(): number | null;
  };
  readonly profiles: {
    facts?(actor: BotUxActor, profileId: string): TripFacts;
    overview?(actor: BotUxActor): SearchOverview;
    list(actor: BotUxActor, page: PageRequest): Promise<Page<SavedProfile>>;
    get(actor: BotUxActor, id: string): Promise<SavedProfile | null>;
  };
  readonly sources: {
    list(actor: BotUxActor, page: PageRequest): Promise<Page<BotUxSource>>;
    get(actor: BotUxActor, id: string): Promise<BotUxSource | null>;
  };
  readonly offers: OfferCards<Projection>;
  /** Read-only local parse of listing text. No network, paid parsing or writes. */
  readonly previewAdmission?: (actor: BotUxActor, input: ManualImport) =>
    Promise<ManualImportPreview & { revisionKey?: string }>;
  readonly previewManualImport: (actor: BotUxActor, text: string) => Promise<ManualImportPreview>;
  readonly diagnostics: (actor: BotUxActor) => Promise<string>;
  /** Apply atomically, honoring revisions and deduplicating requestId. Import links are references only. */
  readonly mutate: (actor: BotUxActor, mutation: BotUxMutation, requestId: string) => Promise<MutationResult>;
  readonly llm?: BotUxLlm;
}
