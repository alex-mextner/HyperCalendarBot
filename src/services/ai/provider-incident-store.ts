// Account incidents and their first observing round are independent of routing circuits.
// A depleted credential in a pool never disables its healthy sibling. Facts are committed
// before trying a fallback; the first bounded round owns its immutable observed outcome.
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { jsonCodec } from '../../utils/json-codec.ts';
import type { ProviderAccountAttempt } from './provider-account.ts';
import { ProviderIncidentChainStore } from './provider-incident-chain.ts';
import {
  incidentFactSchema,
  incidentOutcomeSchema,
  type ProviderAccountNotice,
  type ProviderIncidentFact,
  type ProviderIncidentFailureDisposition,
  type ProviderIncidentOutcome,
  type ProviderIncidentRound,
  type ProviderNoticeDelivery,
} from './provider-incident-types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS provider_incident_account (
  account_key TEXT NOT NULL,
  failure_class TEXT NOT NULL CHECK(failure_class IN ('quota_exhausted', 'auth_failed')),
  failure_scope TEXT NOT NULL CHECK(failure_scope IN ('account', 'model')),
  incident_id TEXT,
  last_attempt_at REAL NOT NULL,
  last_outcome TEXT NOT NULL CHECK(last_outcome IN ('failure', 'answered')),
  notice_round_id TEXT,
  failed_models_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY(account_key, failure_class, failure_scope)
);
CREATE TABLE IF NOT EXISTS provider_incident_observation (
  account_key TEXT NOT NULL,
  model TEXT NOT NULL,
  last_attempt_at REAL NOT NULL,
  last_outcome TEXT NOT NULL CHECK(last_outcome IN ('failure', 'answered')),
  PRIMARY KEY(account_key, model)
);
CREATE TABLE IF NOT EXISTS provider_incident_notice (
  round_id TEXT PRIMARY KEY,
  chain TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  settle_after INTEGER NOT NULL,
  facts_json TEXT NOT NULL,
  outcome_json TEXT,
  delivery_state TEXT NOT NULL CHECK(delivery_state IN ('pending', 'sending', 'sent', 'unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_after INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claim_until INTEGER NOT NULL DEFAULT 0
);`;
interface ObservationRow {
  last_attempt_at: number;
  last_outcome: 'failure' | 'answered';
}
interface AccountRow extends ObservationRow {
  incident_id: string | null;
  notice_round_id: string | null;
  failure_class: ProviderIncidentFact['failureClass'];
  failure_scope: 'account' | 'model';
  failed_models_json: string;
}
interface NoticeRow {
  round_id: string;
  chain: string;
  facts_json: string;
  outcome_json: string | null;
  claim_token: string | null;
}
const factsCodec = jsonCodec(z.array(incidentFactSchema));
const modelsCodec = jsonCodec(z.array(z.string()));
const outcomeCodec = jsonCodec(incidentOutcomeSchema);
const roundIdsCodec = jsonCodec(z.array(z.string()));
const MAX_DELIVERY_ATTEMPTS = 5;

export class ProviderIncidentStore {
  readonly chains: ProviderIncidentChainStore;
  private readonly activeRounds = new Set<string>();
  constructor(private readonly db: Database) {
    db.exec(SCHEMA);
    this.chains = new ProviderIncidentChainStore(db);
  }

  trackRound(roundId: string): void {
    this.activeRounds.add(roundId);
  }

  private readAccount(
    key: string,
    failureClass: ProviderIncidentFact['failureClass'],
    scope: AccountRow['failure_scope'],
  ): AccountRow | null {
    return this.db
      .query<AccountRow, [string, string, string]>(
        'SELECT * FROM provider_incident_account WHERE account_key = ? AND failure_class = ? AND failure_scope = ?',
      )
      .get(key, failureClass, scope);
  }
  private readObservation(key: string, model?: string): ObservationRow | null {
    return model === undefined
      ? this.db
          .query<ObservationRow, [string]>(
            'SELECT * FROM provider_incident_observation WHERE account_key = ? ORDER BY last_attempt_at DESC LIMIT 1',
          )
          .get(key)
      : this.db
          .query<ObservationRow, [string, string]>(
            'SELECT * FROM provider_incident_observation WHERE account_key = ? AND model = ?',
          )
          .get(key, model);
  }
  private observe(key: string, model: string, attemptAt: number, outcome: ObservationRow['last_outcome']): void {
    this.db
      .query(
        'INSERT INTO provider_incident_observation (account_key, model, last_attempt_at, last_outcome) VALUES (?, ?, ?, ?) ON CONFLICT(account_key, model) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_outcome = excluded.last_outcome WHERE provider_incident_observation.last_attempt_at <= excluded.last_attempt_at',
      )
      .run(key, model, attemptAt, outcome);
  }
  private saveAccount(key: string, row: AccountRow): void {
    this.db
      .query(
        'INSERT INTO provider_incident_account (account_key, failure_class, failure_scope, incident_id, last_attempt_at, last_outcome, notice_round_id, failed_models_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_key, failure_class, failure_scope) DO UPDATE SET incident_id = excluded.incident_id, last_attempt_at = excluded.last_attempt_at, last_outcome = excluded.last_outcome, notice_round_id = excluded.notice_round_id, failed_models_json = excluded.failed_models_json',
      )
      .run(
        key,
        row.failure_class,
        row.failure_scope,
        row.incident_id,
        row.last_attempt_at,
        row.last_outcome,
        row.notice_round_id,
        row.failed_models_json,
      );
  }

  private saveFailedRestriction(
    round: ProviderIncidentRound,
    fact: ProviderIncidentFact,
    attemptAt: number,
    previous: AccountRow | null,
    legacyNotified: boolean,
  ): void {
    const scope = fact.failureScope;
    const existingModels =
      previous?.incident_id && scope === 'model' ? modelsCodec.parse(previous.failed_models_json) : [];
    const latest = !previous || previous.last_attempt_at <= attemptAt;
    this.saveAccount(fact.account.key, {
      failure_class: fact.failureClass,
      failure_scope: scope,
      incident_id: previous?.incident_id ?? randomUUID(),
      last_attempt_at: latest ? attemptAt : previous.last_attempt_at,
      last_outcome: latest ? 'failure' : previous.last_outcome,
      notice_round_id: previous?.incident_id ? previous.notice_round_id : legacyNotified ? null : round.id,
      failed_models_json: z.encode(modelsCodec, scope === 'model' ? [...new Set([...existingModels, fact.model])] : []),
    });
  }

  recordFailure(
    round: ProviderIncidentRound,
    fact: ProviderIncidentFact,
    attemptAt: number,
    legacyNotified: boolean,
  ): ProviderIncidentFailureDisposition {
    return this.db
      .transaction((): ProviderIncidentFailureDisposition => {
        // Preserve model evidence when a different account-wide problem begins or recovers.
        const scope = fact.failureScope;
        const previous = this.readAccount(fact.account.key, fact.failureClass, scope);
        const last = this.readObservation(fact.account.key, scope === 'model' ? fact.model : undefined);
        if (
          last &&
          (last.last_attempt_at > attemptAt || (last.last_attempt_at === attemptAt && last.last_outcome === 'answered'))
        )
          return 'stale';
        const notice = this.db
          .query<NoticeRow, [string]>('SELECT * FROM provider_incident_notice WHERE round_id = ?')
          .get(round.id);
        if (!previous?.incident_id && !legacyNotified && notice?.outcome_json) return 'round_settled';
        this.observe(fact.account.key, fact.model, attemptAt, 'failure');
        this.saveFailedRestriction(round, fact, attemptAt, previous, legacyNotified);
        if (previous?.incident_id || legacyNotified) return 'covered';
        const facts = notice ? factsCodec.parse(notice.facts_json) : [];
        facts.push(fact);
        const inserted = this.db
          .query(
            "INSERT INTO provider_incident_notice (round_id, chain, started_at, settle_after, facts_json, delivery_state) VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT(round_id) DO UPDATE SET facts_json = excluded.facts_json WHERE provider_incident_notice.outcome_json IS NULL AND provider_incident_notice.delivery_state = 'pending'",
          )
          .run(round.id, round.chain, round.startedAtMs, round.settleAfterMs, z.encode(factsCodec, facts));
        if (!inserted.changes) throw new Error('Provider incident notice no longer accepts facts');
        return 'covered';
      })
      .immediate();
  }

  private saveAnsweredRestriction(previous: AccountRow, attempt: ProviderAccountAttempt): void {
    const models =
      previous.failure_scope === 'model'
        ? modelsCodec.parse(previous.failed_models_json).filter((model) => model !== attempt.model)
        : [];
    const recovered =
      previous.failure_scope === 'model' ? models.length === 0 : previous.last_attempt_at <= attempt.startedAtMs;
    const latest = previous.last_attempt_at <= attempt.startedAtMs;
    this.saveAccount(attempt.account.key, {
      ...previous,
      incident_id: recovered ? null : previous.incident_id,
      last_attempt_at: latest ? attempt.startedAtMs : previous.last_attempt_at,
      last_outcome: latest ? 'answered' : previous.last_outcome,
      notice_round_id: recovered ? null : previous.notice_round_id,
      failed_models_json: z.encode(modelsCodec, recovered ? [] : models),
    });
  }

  recordAnswer(attempt: ProviderAccountAttempt): void {
    this.db
      .transaction(() => {
        const observation = this.readObservation(attempt.account.key, attempt.model);
        if (observation && observation.last_attempt_at > attempt.startedAtMs) return;
        this.observe(attempt.account.key, attempt.model, attempt.startedAtMs, 'answered');
        const restrictions = this.db
          .query<AccountRow, [string]>('SELECT * FROM provider_incident_account WHERE account_key = ?')
          .all(attempt.account.key);
        for (const previous of restrictions) this.saveAnsweredRestriction(previous, attempt);
      })
      .immediate();
  }

  releaseRound(roundId: string): void {
    this.activeRounds.delete(roundId);
  }

  settle(roundId: string, outcome: ProviderIncidentOutcome): boolean {
    this.releaseRound(roundId);
    const changed = this.db
      .query(
        `UPDATE provider_incident_notice SET outcome_json = ? WHERE round_id = ? AND outcome_json IS NULL AND delivery_state = 'pending'`,
      )
      .run(z.encode(outcomeCodec, outcome), roundId);
    return changed.changes > 0;
  }

  /** An interrupted round has no observed fallback outcome. A lost send acknowledgement must never be replayed. */
  recover(now: number): void {
    this.db
      .transaction(() => {
        const abandoned = this.db
          .query<NoticeRow, [number]>(
            `SELECT * FROM provider_incident_notice WHERE outcome_json IS NULL AND settle_after <= ? AND delivery_state = 'pending'`,
          )
          .all(now);
        for (const row of abandoned) {
          if (this.activeRounds.has(row.round_id)) continue;
          this.settle(row.round_id, {
            kind: 'unconfirmed',
            chain: row.chain,
            observedAtMs: now,
            reason: 'interrupted',
          });
        }
        this.db
          .query(
            `UPDATE provider_incident_notice SET delivery_state = 'unknown', claim_token = NULL WHERE delivery_state = 'sending' AND claim_until <= ?`,
          )
          .run(now);
      })
      .immediate();
  }

  nextWakeAt(deliveryEnabled: boolean): number | null {
    const row = this.db
      .query<
        { at: number | null },
        [number, number, string]
      >(`SELECT MIN(CASE WHEN delivery_state = 'sending' THEN claim_until WHEN outcome_json IS NULL THEN settle_after ELSE retry_after END) AS at
      FROM provider_incident_notice WHERE delivery_state = 'sending' OR (delivery_state = 'pending' AND attempts < ? AND (outcome_json IS NULL OR ? = 1) AND (outcome_json IS NOT NULL OR round_id NOT IN (SELECT value FROM json_each(?))))`)
      .get(MAX_DELIVERY_ATTEMPTS, deliveryEnabled ? 1 : 0, z.encode(roundIdsCodec, [...this.activeRounds]));
    return row?.at ?? null;
  }

  ready(now: number): string[] {
    return this.db
      .query<{ round_id: string }, [number, number]>(
        `SELECT round_id FROM provider_incident_notice WHERE delivery_state = 'pending' AND outcome_json IS NOT NULL AND retry_after <= ? AND attempts < ? ORDER BY started_at LIMIT 20`,
      )
      .all(now, MAX_DELIVERY_ATTEMPTS)
      .map((row) => row.round_id);
  }

  claim(roundId: string, now: number): { token: string; notice: ProviderAccountNotice } | null {
    return this.db
      .transaction(() => {
        const token = randomUUID();
        const row = this.db
          .query<
            NoticeRow,
            [string, number, string, number, number]
          >(`UPDATE provider_incident_notice SET delivery_state = 'sending', claim_token = ?, claim_until = ?, attempts = attempts + 1
        WHERE round_id = ? AND delivery_state = 'pending' AND outcome_json IS NOT NULL AND retry_after <= ? AND attempts < ? RETURNING *`)
          .get(token, now + 30_000, roundId, now, MAX_DELIVERY_ATTEMPTS);
        if (!row?.outcome_json) return null;
        return {
          token,
          notice: {
            facts: factsCodec.parse(row.facts_json),
            outcome: outcomeCodec.parse(row.outcome_json),
          },
        };
      })
      .immediate();
  }

  acknowledge(roundId: string, token: string, result: ProviderNoticeDelivery, now: number): void {
    this.db
      .query(`UPDATE provider_incident_notice SET delivery_state = ?, retry_after = ?, claim_token = NULL, claim_until = 0
      WHERE round_id = ? AND delivery_state = 'sending' AND claim_token = ?`)
      .run(
        result.kind === 'rejected' ? 'pending' : result.kind,
        now + (result.kind === 'rejected' ? (result.retryAfterMs ?? 60_000) : 60_000),
        roundId,
        token,
      );
  }
}
