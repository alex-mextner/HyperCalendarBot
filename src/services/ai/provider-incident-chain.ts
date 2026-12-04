// Durable coverage of a full failure after an account restriction. Pure transient alerts keep their existing policy.
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { jsonCodec } from '../../utils/json-codec.ts';
import {
  incidentOutcomeSchema,
  type ProviderIncidentOutcome,
  type ProviderIncidentRound,
} from './provider-incident-types.ts';

const modelsCodec = jsonCodec(z.array(z.string()));
const outcomeCodec = jsonCodec(incidentOutcomeSchema);

interface ChainRow {
  next_generation: number;
  settled_generation: number;
  state: 'answered' | 'failed';
  managed: number;
}
export interface ProviderChainCoverage {
  managed: boolean;
  stale: boolean;
}

export class ProviderIncidentChainStore {
  constructor(private readonly db: Database) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS provider_incident_chain (chain TEXT PRIMARY KEY, next_generation INTEGER NOT NULL DEFAULT 0, settled_generation INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'answered', managed INTEGER NOT NULL DEFAULT 0, observed_at INTEGER NOT NULL DEFAULT 0)",
    );
  }

  /** SQLite allocates order across processes and restarts; a wall-clock step cannot reorder completions. */
  begin(chain: string): number {
    const row = this.db
      .query<{ next_generation: number }, [string]>(
        'INSERT INTO provider_incident_chain (chain, next_generation) VALUES (?, 1) ON CONFLICT(chain) DO UPDATE SET next_generation = next_generation + 1 RETURNING next_generation',
      )
      .get(chain);
    if (!row) throw new Error('Provider round generation could not be reserved');
    return row.next_generation;
  }

  private current(chain: string): ChainRow | null {
    return this.db.query<ChainRow, [string]>('SELECT * FROM provider_incident_chain WHERE chain = ?').get(chain);
  }

  private observe(round: ProviderIncidentRound, state: ChainRow['state'], managed: boolean, at: number): void {
    this.db
      .query(
        'UPDATE provider_incident_chain SET settled_generation = ?, state = ?, managed = ?, observed_at = ? WHERE chain = ? AND settled_generation <= ?',
      )
      .run(round.generation, state, managed ? 1 : 0, at, round.chain, round.generation);
  }

  private restrictedDependency(round: ProviderIncidentRound): boolean {
    for (const dependency of round.accounts) {
      const rows = this.db
        .query<{ failure_scope: string; failed_models_json: string }, [string]>(
          'SELECT failure_scope, failed_models_json FROM provider_incident_account WHERE account_key = ? AND incident_id IS NOT NULL',
        )
        .all(dependency.key);
      if (
        rows.some(
          (row) =>
            row.failure_scope === 'account' || modelsCodec.parse(row.failed_models_json).includes(dependency.model),
        )
      )
        return true;
    }
    return false;
  }

  answer(round: ProviderIncidentRound, at: number): boolean {
    if (round.generation === null) return false;
    return this.db
      .transaction(() => {
        const current = this.current(round.chain);
        if (!current || current.settled_generation > (round.generation ?? 0)) return false;
        this.observe(round, 'answered', false, at);
        return true;
      })
      .immediate();
  }

  fail(
    round: ProviderIncidentRound,
    outcome: Exclude<ProviderIncidentOutcome, { kind: 'answered' }>,
    noticeCovered = false,
  ): ProviderChainCoverage {
    if (round.generation === null) return { managed: false, stale: false };
    return this.db
      .transaction(() => {
        const current = this.current(round.chain);
        if (current && current.settled_generation > (round.generation ?? 0)) return { managed: false, stale: true };
        const continuing = current?.state === 'failed' && current.managed === 1;
        const managed = continuing || noticeCovered || round.managedAccountFailure || this.restrictedDependency(round);
        if (managed && !continuing && !noticeCovered) {
          // Existing quota facts in this round already provide the notice. A later new full outage
          // gets an outcome-only notice; previously announced quota facts are never repeated.
          const existing = this.db
            .query<{ outcome_json: string | null }, [string]>(
              'SELECT outcome_json FROM provider_incident_notice WHERE round_id = ?',
            )
            .get(round.id);
          // An earlier deadline notice stays historical; a later confirmed full outage has its own stable identity.
          const noticeId = existing?.outcome_json ? `${round.id}:outage` : round.id;
          this.db
            .query(
              "INSERT INTO provider_incident_notice (round_id, chain, started_at, settle_after, facts_json, outcome_json, delivery_state) VALUES (?, ?, ?, ?, '[]', ?, 'pending') ON CONFLICT(round_id) DO NOTHING",
            )
            .run(
              noticeId,
              round.chain,
              round.startedAtMs,
              round.settleAfterMs,
              z.encode(outcomeCodec, { ...outcome, lastAttempt: outcome.lastAttempt ?? round.lastAttempt }),
            );
        }
        this.observe(round, 'failed', managed, outcome.observedAtMs);
        return { managed, stale: false };
      })
      .immediate();
  }
}
