import type {
  CollectionConfig,
  CollectionMode,
  MandateCollectionRecord,
  MandateFailureReason,
} from '../shared/types.ts';
import type { CloudEventEnvelope } from './ports/types.ts';

export type MandateTransitionErrorCode =
  | 'DEBIT_BEFORE_NOTIFICATION_LAG'
  | 'DEBIT_CAP_EXCEEDED'
  | 'DAILY_DEBIT_LIMIT_REACHED'
  | 'MISSING_FAILURE_REASON'
  | 'RETRY_BACKOFF_NOT_ELAPSED'
  | 'INVALID_STATE_TRANSITION'
  | 'INVALID_AMOUNT';

export class MandateStateTransitionError extends Error {
  readonly code: MandateTransitionErrorCode;

  constructor(code: MandateTransitionErrorCode, message: string) {
    super(message);
    this.name = 'MandateStateTransitionError';
    this.code = code;
  }
}

export type MandateTransitionEvent =
  | { type: 'NOTIFY'; nowIso: string }
  | { type: 'ATTEMPT_DEBIT'; nowIso: string; debitsAttemptedToday?: number }
  | { type: 'COLLECT_SUCCESS'; nowIso: string; valueDate: string; utrMock: string }
  | { type: 'COLLECT_FAILED'; nowIso: string; failureReason: MandateFailureReason }
  | { type: 'RETRY'; nowIso: string }
  | { type: 'CANCEL'; nowIso: string; cancelledReason: string };

const TERMINAL_NON_RETRYABLE_REASONS = new Set<MandateFailureReason>([
  'mandate_revoked',
  'account_frozen',
  'consent_revoked',
]);

export function isRetryableFailureReason(reason: MandateFailureReason): boolean {
  return !TERMINAL_NON_RETRYABLE_REASONS.has(reason);
}

export function computeEarliestDebitMs(notifiedAtMs: number, lagHours: number): number {
  return notifiedAtMs + lagHours * 3_600_000;
}

export function computeNextRetryMs(attemptedAtMs: number, backoffHours: number): number {
  return attemptedAtMs + backoffHours * 3_600_000;
}

export function canAttemptMandateDebit(params: {
  record: MandateCollectionRecord;
  nowMs: number;
  collectionConfig: CollectionConfig;
  debitsAttemptedToday: number;
}): { allowed: boolean; code?: MandateTransitionErrorCode; reason?: string } {
  const { record, nowMs, collectionConfig, debitsAttemptedToday } = params;

  if (record.status !== 'notified' && record.status !== 'retried') {
    return {
      allowed: false,
      code: 'INVALID_STATE_TRANSITION',
      reason: `Cannot attempt debit from status '${record.status}'.`,
    };
  }

  if (!Number.isInteger(record.amount_paise) || record.amount_paise <= 0) {
    return {
      allowed: false,
      code: 'INVALID_AMOUNT',
      reason: `Debit amount must be a positive integer in paise; got ${record.amount_paise}.`,
    };
  }

  if (record.amount_paise > collectionConfig.max_debit_per_attempt_paise) {
    return {
      allowed: false,
      code: 'DEBIT_CAP_EXCEEDED',
      reason: `DEBIT_CAP_EXCEEDED: Amount ${record.amount_paise} exceeds max_debit_per_attempt_paise (${collectionConfig.max_debit_per_attempt_paise}).`,
    };
  }

  if (!record.notified_at_iso) {
    return {
      allowed: false,
      code: 'DEBIT_BEFORE_NOTIFICATION_LAG',
      reason: 'DEBIT_BEFORE_NOTIFICATION_LAG: Pre-debit notification has not been sent.',
    };
  }

  const notifiedMs = Date.parse(record.notified_at_iso);
  const earliestMs = Math.max(
    computeEarliestDebitMs(notifiedMs, collectionConfig.notification_lag_hours),
    record.earliest_debit_at_iso ? Date.parse(record.earliest_debit_at_iso) : 0
  );
  if (nowMs < earliestMs) {
    return {
      allowed: false,
      code: 'DEBIT_BEFORE_NOTIFICATION_LAG',
      reason: `DEBIT_BEFORE_NOTIFICATION_LAG: Debit attempted at ${new Date(nowMs).toISOString()} before earliest allowed ${new Date(earliestMs).toISOString()}.`,
    };
  }

  if (record.status === 'retried' && record.next_retry_at_iso) {
    const nextRetryMs = Date.parse(record.next_retry_at_iso);
    if (nowMs < nextRetryMs) {
      return {
        allowed: false,
        code: 'RETRY_BACKOFF_NOT_ELAPSED',
        reason: `RETRY_BACKOFF_NOT_ELAPSED: Retry scheduled for ${record.next_retry_at_iso}.`,
      };
    }
  }

  if (debitsAttemptedToday >= collectionConfig.max_debits_per_day) {
    return {
      allowed: false,
      code: 'DAILY_DEBIT_LIMIT_REACHED',
      reason: `DAILY_DEBIT_LIMIT_REACHED: Already attempted ${debitsAttemptedToday}/${collectionConfig.max_debits_per_day} debits for merchant today.`,
    };
  }

  return { allowed: true };
}

export function createDueAndNotifyMandate(params: {
  id: string;
  runKey: string;
  lineId: string;
  merchantId: string;
  lenderId: string;
  mandateId: string;
  dueDate: string;
  amountPaise: number;
  nowIso: string;
  collectionConfig: CollectionConfig;
  skipNotice?: boolean;
}): MandateCollectionRecord {
  if (!Number.isInteger(params.amountPaise) || params.amountPaise <= 0) {
    throw new MandateStateTransitionError(
      'INVALID_AMOUNT',
      `Mandate collection amount must be a positive integer in paise; got ${params.amountPaise}.`
    );
  }
  if (params.amountPaise > params.collectionConfig.max_debit_per_attempt_paise) {
    throw new MandateStateTransitionError(
      'DEBIT_CAP_EXCEEDED',
      `DEBIT_CAP_EXCEEDED: Amount ${params.amountPaise} exceeds max_debit_per_attempt_paise (${params.collectionConfig.max_debit_per_attempt_paise}).`
    );
  }

  const base: MandateCollectionRecord = {
    id: params.id,
    run_key: params.runKey,
    line_id: params.lineId,
    merchant_id: params.merchantId,
    lender_id: params.lenderId,
    mandate_id: params.mandateId,
    rail: params.collectionConfig.rail,
    due_date: params.dueDate,
    amount_paise: params.amountPaise,
    status: 'due_computed',
    notified_at_iso: null,
    earliest_debit_at_iso: null,
    debit_attempted_at_iso: null,
    settled_at_iso: null,
    value_date: null,
    attempt_count: 0,
    max_retries: params.collectionConfig.max_retries,
    next_retry_at_iso: null,
    failure_reason: null,
    cancelled_reason: null,
    arrears_booked: false,
    arrears_amount_paise: 0,
    utr_mock: null,
    idempotency_key: `mnd:${params.runKey}:${params.id}`,
    created_at: params.nowIso,
    updated_at: params.nowIso,
  };

  if (params.skipNotice) {
    return base;
  }
  return transitionMandateCollection(base, { type: 'NOTIFY', nowIso: params.nowIso }, params.collectionConfig);
}

export function transitionMandateCollection(
  record: MandateCollectionRecord,
  event: MandateTransitionEvent,
  collectionConfig: CollectionConfig,
  ctx?: { debitsAttemptedToday?: number }
): MandateCollectionRecord {
  const next: MandateCollectionRecord = { ...record };

  switch (event.type) {
    case 'NOTIFY': {
      if (record.status !== 'due_computed') {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Cannot NOTIFY from status '${record.status}'.`
        );
      }
      const notifiedMs = Date.parse(event.nowIso);
      if (Number.isNaN(notifiedMs)) {
        throw new MandateStateTransitionError('INVALID_STATE_TRANSITION', `Invalid nowIso '${event.nowIso}'.`);
      }
      next.status = 'notified';
      next.notified_at_iso = event.nowIso;
      next.earliest_debit_at_iso = new Date(
        computeEarliestDebitMs(notifiedMs, collectionConfig.notification_lag_hours)
      ).toISOString();
      next.updated_at = event.nowIso;
      return next;
    }

    case 'ATTEMPT_DEBIT': {
      const nowMs = Date.parse(event.nowIso);
      if (Number.isNaN(nowMs)) {
        throw new MandateStateTransitionError('INVALID_STATE_TRANSITION', `Invalid nowIso '${event.nowIso}'.`);
      }
      const debitsToday = event.debitsAttemptedToday ?? ctx?.debitsAttemptedToday ?? 0;
      const guard = canAttemptMandateDebit({
        record,
        nowMs,
        collectionConfig,
        debitsAttemptedToday: debitsToday,
      });
      if (!guard.allowed) {
        throw new MandateStateTransitionError(
          guard.code ?? 'INVALID_STATE_TRANSITION',
          guard.reason ?? 'Mandate debit guard rejected attempt.'
        );
      }
      next.status = 'debit_attempted';
      next.debit_attempted_at_iso = event.nowIso;
      next.attempt_count = record.attempt_count + 1;
      next.next_retry_at_iso = null;
      next.updated_at = event.nowIso;
      return next;
    }

    case 'COLLECT_SUCCESS': {
      if (record.status !== 'debit_attempted') {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Cannot mark COLLECT_SUCCESS from status '${record.status}'.`
        );
      }
      next.status = 'collected';
      next.settled_at_iso = event.nowIso;
      next.value_date = event.valueDate;
      next.utr_mock = event.utrMock;
      next.failure_reason = null;
      next.next_retry_at_iso = null;
      next.updated_at = event.nowIso;
      return next;
    }

    case 'COLLECT_FAILED': {
      if (record.status !== 'debit_attempted') {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Cannot mark COLLECT_FAILED from status '${record.status}'.`
        );
      }
      if (!event.failureReason || typeof event.failureReason !== 'string' || event.failureReason.trim() === '') {
        throw new MandateStateTransitionError(
          'MISSING_FAILURE_REASON',
          'MISSING_FAILURE_REASON: failure_reason is required when transitioning to failed.'
        );
      }
      const failedMs = Date.parse(event.nowIso);
      const retryAllowed =
        isRetryableFailureReason(event.failureReason) &&
        record.attempt_count <= collectionConfig.max_retries;
      next.status = 'failed';
      next.failure_reason = event.failureReason;
      next.next_retry_at_iso =
        retryAllowed && !Number.isNaN(failedMs)
          ? new Date(computeNextRetryMs(failedMs, collectionConfig.retry_backoff_hours)).toISOString()
          : null;
      next.updated_at = event.nowIso;
      return next;
    }

    case 'RETRY': {
      if (record.status !== 'failed') {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Cannot RETRY from status '${record.status}'.`
        );
      }
      if (!record.failure_reason || !isRetryableFailureReason(record.failure_reason)) {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Failure reason '${String(record.failure_reason)}' is terminal and non-retryable.`
        );
      }
      if (record.attempt_count > collectionConfig.max_retries) {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Retry limit exhausted (${record.attempt_count - 1}/${collectionConfig.max_retries} retries used).`
        );
      }
      next.status = 'retried';
      next.updated_at = event.nowIso;
      return next;
    }

    case 'CANCEL': {
      if (record.status === 'collected' || record.status === 'cancelled' || record.status === 'debit_attempted') {
        throw new MandateStateTransitionError(
          'INVALID_STATE_TRANSITION',
          `Cannot CANCEL from status '${record.status}'.`
        );
      }
      next.status = 'cancelled';
      next.cancelled_reason = event.cancelledReason;
      next.next_retry_at_iso = null;
      next.updated_at = event.nowIso;
      return next;
    }
  }
}

export function buildMandateCollectionCloudEvent(
  record: MandateCollectionRecord,
  options?: {
    eventId?: string;
    source?: string;
    timeIso?: string;
    collectionMode?: CollectionMode;
  }
): CloudEventEnvelope {
  return {
    specversion: '1.0',
    id: options?.eventId ?? `evt_mnd_${record.id}_${record.status}_${record.attempt_count}`,
    source: options?.source ?? 'urn:adaptive-merchant-credit:mandate-engine',
    type: 'in.amc.mandate.collection.v1',
    time: options?.timeIso ?? record.updated_at,
    datacontenttype: 'application/json',
    subject: record.merchant_id,
    data: {
      collection_id: record.id,
      merchant_id: record.merchant_id,
      lender_id: record.lender_id,
      mandate_id: record.mandate_id,
      rail: record.rail,
      collection_mode: options?.collectionMode ?? 'settle_then_sweep',
      amount_paise: record.amount_paise,
      status: record.status,
      due_date: record.due_date,
      attempt_count: record.attempt_count,
      ...(record.notified_at_iso ? { notified_at_iso: record.notified_at_iso } : {}),
      ...(record.earliest_debit_at_iso ? { earliest_debit_at_iso: record.earliest_debit_at_iso } : {}),
      ...(record.failure_reason ? { failure_reason: record.failure_reason } : {}),
      ...(record.value_date ? { value_date: record.value_date } : {}),
      ...(record.utr_mock ? { utr_mock: record.utr_mock } : {}),
      ...(record.cancelled_reason ? { cancelled_reason: record.cancelled_reason } : {}),
    },
  };
}
