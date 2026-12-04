import { z } from 'zod';
import { providerAccountSchema } from './provider-account.ts';

export const incidentFactSchema = z.object({
  account: providerAccountSchema,
  model: z.string(),
  chain: z.string(),
  failureClass: z.enum(['quota_exhausted', 'auth_failed']),
  failureScope: z.enum(['account', 'model']),
  status: z.number().nullable(),
  resetHint: z.string().nullable(),
  retryAtMs: z.number().nullable(),
  observedAtMs: z.number(),
});
export type ProviderIncidentFact = z.infer<typeof incidentFactSchema>;
/** Only a covered fact owns a notice; stale observations are no-ops, while settled rounds cannot accept new facts. */
export type ProviderIncidentFailureDisposition = 'covered' | 'stale' | 'round_settled';
const lastAttemptSchema = z.object({
  account: providerAccountSchema,
  model: z.string(),
  chain: z.string(),
  state: z.enum(['failed', 'unconfirmed', 'blocked']),
  status: z.number().nullable(),
});
export type ProviderIncidentAttempt = z.infer<typeof lastAttemptSchema>;
export const incidentOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('answered'),
    account: providerAccountSchema,
    model: z.string(),
    chain: z.string(),
    observedAtMs: z.number(),
  }),
  z.object({
    kind: z.literal('exhausted'),
    chain: z.string(),
    observedAtMs: z.number(),
    lastAttempt: lastAttemptSchema.optional(),
  }),
  z.object({
    kind: z.literal('blocked'),
    chain: z.string(),
    observedAtMs: z.number(),
    reason: z.literal('safety'),
    lastAttempt: lastAttemptSchema.optional(),
  }),
  z.object({
    kind: z.literal('unconfirmed'),
    chain: z.string(),
    observedAtMs: z.number(),
    reason: z.enum(['cancelled', 'deadline', 'interrupted', 'output_limit']),
    lastAttempt: lastAttemptSchema.optional(),
  }),
]);
export type ProviderIncidentOutcome = z.infer<typeof incidentOutcomeSchema>;
export interface ProviderIncidentRound {
  id: string;
  chain: string;
  requestId?: string;
  startedAtMs: number;
  settleAfterMs: number;
  managedAccountFailure: boolean;
  generation: number | null;
  /** Process-local start order also exists when SQLite generation allocation fails. */
  localOrdinal: number;
  accounts: Array<{ key: string; model: string }>;
  /** The schema-recovery caller owns settlement, bounded by this original round deadline. */
  deferredSettlement?: boolean;
  outcome?: ProviderIncidentOutcome;
  lastAttempt?: ProviderIncidentAttempt;
}
export interface ProviderAccountNotice {
  facts: ProviderIncidentFact[];
  outcome: ProviderIncidentOutcome;
}
export type ProviderNoticeDelivery =
  | { kind: 'sent' }
  | { kind: 'unknown' }
  | { kind: 'rejected'; retryAfterMs?: number };
