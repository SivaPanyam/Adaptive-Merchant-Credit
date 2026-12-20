import { z } from 'zod';
import type { CloudEventEnvelope } from './types.ts';

export const ALLOWED_EVENT_TYPES = [
  'in.amc.settlement.recorded.v1',
  'in.amc.stress.detected.v1',
  'in.amc.lender.decision.v1',
  'in.amc.mandate.collection.v1',
  'in.amc.audit.recorded.v1',
] as const;

export const CloudEventEnvelopeSchema = z
  .object({
    specversion: z.literal('1.0'),
    id: z.string().min(4).max(128),
    source: z.string().min(3).max(200),
    type: z.enum(ALLOWED_EVENT_TYPES),
    time: z.string().datetime(),
    datacontenttype: z.literal('application/json'),
    subject: z.string().min(1).max(200).optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

const EventPayloadSchemas: Record<CloudEventEnvelope['type'], z.ZodTypeAny> = {
  'in.amc.settlement.recorded.v1': z
    .object({
      merchant_id: z.string().min(1),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      net_settlement_paise: z.number().int(),
      txn_count: z.number().int().min(0),
    })
    .passthrough(),
  'in.amc.stress.detected.v1': z
    .object({
      merchant_id: z.string().min(1),
      lender_id: z.string().min(1),
      stress_score: z.number().min(0).max(100),
      estimated_drop_pct: z.number().min(0).max(100),
      advisory_only: z.boolean(),
    })
    .passthrough(),
  'in.amc.lender.decision.v1': z
    .object({
      decision_id: z.string().min(1),
      lender_id: z.string().min(1),
      merchant_id: z.string().min(1),
      selected_action: z.enum([
        'none',
        'nudge_only',
        'holiday',
        'restructure',
        'human_review',
        'rate_stepdown',
      ]),
      approved: z.boolean(),
      advisory_only: z.boolean(),
    })
    .passthrough(),
  'in.amc.mandate.collection.v1': z
    .object({
      merchant_id: z.string().min(1),
      lender_id: z.string().min(1),
      amount_paise: z.number().int().min(0),
      status: z.enum([
        'due_computed',
        'notified',
        'debit_attempted',
        'collected',
        'failed',
        'retried',
        'cancelled',
      ]),
    })
    .passthrough(),
  'in.amc.audit.recorded.v1': z
    .object({
      actor_id: z.string().min(1),
      action: z.string().min(1),
      entity_id: z.string().min(1),
      hash: z.string().min(8).optional(),
    })
    .passthrough(),
};

export function validateCloudEventAgainstSchema(event: unknown): { ok: boolean; errors: string[] } {
  const envCheck = CloudEventEnvelopeSchema.safeParse(event);
  if (!envCheck.success) {
    return { ok: false, errors: envCheck.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  }
  const payloadSchema = EventPayloadSchemas[envCheck.data.type];
  const payloadCheck = payloadSchema.safeParse(envCheck.data.data);
  if (!payloadCheck.success) {
    return {
      ok: false,
      errors: payloadCheck.error.issues.map((i) => `data.${i.path.join('.')}: ${i.message}`),
    };
  }
  return { ok: true, errors: [] };
}

export interface JsonSchemaLike {
  type?: string;
  required?: string[];
  properties?: Record<string, { type?: string; enum?: unknown[] }>;
}

/**
 * Checks JSON Schema backward compatibility:
 * - Adding optional fields is allowed.
 * - Removing previously required fields or existing properties breaks compatibility.
 * - Changing a property's primitive type breaks compatibility.
 */
export function checkEventSchemaBackwardCompat(
  oldSchema: JsonSchemaLike,
  newSchema: JsonSchemaLike
): { compatible: boolean; breaking_changes: string[] } {
  const breaking: string[] = [];
  const oldProps = oldSchema.properties ?? {};
  const newProps = newSchema.properties ?? {};
  const oldReq = new Set(oldSchema.required ?? []);
  const newReq = new Set(newSchema.required ?? []);

  for (const field of oldReq) {
    if (!newReq.has(field)) {
      breaking.push(`Removed required field from required[]: ${field}`);
    }
    if (!(field in newProps)) {
      breaking.push(`Removed required property: ${field}`);
    }
  }

  for (const [key, oldDef] of Object.entries(oldProps)) {
    if (!(key in newProps)) {
      if (!oldReq.has(key)) breaking.push(`Removed existing property: ${key}`);
      continue;
    }
    const newDef = newProps[key];
    if (oldDef.type && newDef.type && oldDef.type !== newDef.type) {
      breaking.push(`Changed property type for '${key}': ${oldDef.type} -> ${newDef.type}`);
    }
  }

  for (const field of newReq) {
    if (!oldReq.has(field)) {
      breaking.push(`Added new required field '${field}' (breaks older producers)`);
    }
  }

  return { compatible: breaking.length === 0, breaking_changes: breaking };
}
