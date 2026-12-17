import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import * as yaml from 'js-yaml';
import { z } from 'zod';
import type { UserRole } from '../shared/types.ts';

export const TOKEN_ISSUER = 'adaptive-merchant-credit';
export const TOKEN_AUDIENCE = 'adaptive-merchant-credit-api';

export interface AuthPrincipal {
  iss: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
  actor_id: string;
  role: UserRole;
  merchant_id?: string;
  impersonated_by?: string;
}

export interface AuthenticatedRequest extends Request {
  principal?: AuthPrincipal;
}

export interface StaffEntry {
  actor_id: string;
  name: string;
  role: Exclude<UserRole, 'merchant'>;
  password_hash: string;
  mock_sso_id: string;
}

const StaffFileSchema = z.object({
  staff: z.array(
    z.object({
      actor_id: z.string().min(2).max(64),
      name: z.string().min(2).max(120),
      role: z.enum(['lender_officer', 'lender_checker', 'ops_analyst', 'compliance_reader', 'admin']),
      password_hash: z.string().min(20),
      mock_sso_id: z.string().min(4).max(120),
    })
  ),
});

let cachedStaffDirectory: StaffEntry[] | null = null;

export function loadStaffDirectory(forceReload = false): StaffEntry[] {
  if (cachedStaffDirectory && !forceReload) return cachedStaffDirectory;
  const staffPath = path.resolve(process.cwd(), 'config', 'staff.yaml');
  const raw = fs.readFileSync(staffPath, 'utf-8');
  const parsed = StaffFileSchema.parse(yaml.load(raw));
  cachedStaffDirectory = parsed.staff;
  return cachedStaffDirectory;
}

export function getSessionSigningSecret(): string {
  const envSecret = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === 'production') {
    if (!envSecret || envSecret.length < 32) {
      throw new Error(
        'FATAL: SESSION_SECRET environment variable (>= 32 chars) is required when NODE_ENV=production.'
      );
    }
    return envSecret;
  }
  return envSecret && envSecret.length >= 16 ? envSecret : EPHEMERAL_DEV_SECRET;
}

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');

export function verifyScryptPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function verifyStaffCredentials(
  actorId: string,
  creds: { password?: string; mock_sso_id?: string },
  demoMode: boolean
): { ok: true; staff: StaffEntry } | { ok: false; status: number; error: string } {
  const staff = loadStaffDirectory().find((s) => s.actor_id === actorId);
  if (!staff) {
    return { ok: false, status: 401, error: 'Invalid credentials: unknown actor_id.' };
  }

  if (creds.password) {
    if (!verifyScryptPassword(creds.password, staff.password_hash)) {
      return { ok: false, status: 401, error: 'Invalid credentials: password mismatch.' };
    }
    return { ok: true, staff };
  }

  if (creds.mock_sso_id) {
    if (!demoMode) {
      return {
        ok: false,
        status: 403,
        error: 'Mock SSO authentication is disabled when DEMO_MODE is off.',
      };
    }
    const a = Buffer.from(creds.mock_sso_id, 'utf-8');
    const b = Buffer.from(staff.mock_sso_id, 'utf-8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, status: 401, error: 'Invalid mock SSO identifier.' };
    }
    return { ok: true, staff };
  }

  return { ok: false, status: 400, error: 'Either password or mock_sso_id is required.' };
}

export function signSessionToken(
  payload: Omit<AuthPrincipal, 'iss' | 'aud' | 'jti' | 'iat' | 'exp'>,
  ttlSeconds = 1800
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const full: AuthPrincipal = {
    iss: TOKEN_ISSUER,
    aud: TOKEN_AUDIENCE,
    jti: crypto.randomUUID(),
    iat: nowSec,
    exp: nowSec + ttlSeconds,
    ...payload,
  };
  const encoded = Buffer.from(JSON.stringify(full), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): AuthPrincipal | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSigningSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as AuthPrincipal;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      parsed.iss !== TOKEN_ISSUER ||
      parsed.aud !== TOKEN_AUDIENCE ||
      !parsed.jti ||
      !parsed.actor_id ||
      !parsed.role ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < nowSec
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function requireAuth(allowedRoles?: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Unauthorized: Bearer session token required.' });
      return;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    const principal = verifySessionToken(token);
    if (!principal) {
      res.status(401).json({ error: 'Unauthorized: Invalid or expired session token.' });
      return;
    }
    if (allowedRoles && !allowedRoles.includes(principal.role)) {
      res.status(403).json({
        error: `Forbidden: Role '${principal.role}' is not permitted for this endpoint.`,
      });
      return;
    }
    req.principal = principal;
    next();
  };
}

/**
 * Enforces row-level merchant scoping:
 * - Role 'merchant' may ONLY access/mutate their own merchant_id.
 */
export function requireMerchantScope(
  req: AuthenticatedRequest,
  res: Response,
  targetMerchantId: string
): boolean {
  const p = req.principal;
  if (!p) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  if (p.role === 'merchant' && p.merchant_id !== targetMerchantId) {
    res.status(403).json({
      error: `Forbidden: Merchant principal '${p.merchant_id}' cannot access merchant '${targetMerchantId}'.`,
    });
    return false;
  }
  return true;
}

interface OtpChallenge {
  challenge_id: string;
  phone: string;
  merchant_id: string;
  otp_hash: string;
  expires_at_ms: number;
  attempts: number;
}

const otpChallenges = new Map<string, OtpChallenge>();

function hashOtp(otp: string, salt: string): string {
  return crypto.createHash('sha256').update(`${salt}:${otp}`).digest('hex');
}

export function createOtpChallenge(params: {
  phone: string;
  merchant_id: string;
  demoMode: boolean;
}): {
  challenge_id: string;
  expires_in_sec: number;
  masked_phone: string;
  demo_otp?: string;
} {
  const challenge_id = `otp_${crypto.randomBytes(6).toString('hex')}`;
  const configuredDemoOtp =
    process.env.DEMO_OTP && /^\d{6}$/.test(process.env.DEMO_OTP) ? process.env.DEMO_OTP : '123456';
  const otp = params.demoMode ? configuredDemoOtp : String(crypto.randomInt(100000, 999999));

  // Prune expired challenges
  const nowMs = Date.now();
  for (const [k, c] of otpChallenges.entries()) {
    if (c.expires_at_ms < nowMs) otpChallenges.delete(k);
  }

  otpChallenges.set(challenge_id, {
    challenge_id,
    phone: params.phone,
    merchant_id: params.merchant_id,
    otp_hash: hashOtp(otp, challenge_id),
    expires_at_ms: nowMs + 300_000,
    attempts: 0,
  });

  const masked_phone = `${params.phone.slice(0, 4)}••••${params.phone.slice(-3)}`;
  return {
    challenge_id,
    expires_in_sec: 300,
    masked_phone,
    ...(params.demoMode ? { demo_otp: otp } : {}),
  };
}

export function verifyOtpChallenge(params: {
  phone: string;
  otp: string;
  challenge_id?: string;
}): { ok: true; merchant_id: string } | { ok: false; error: string } {
  const nowMs = Date.now();
  let target: OtpChallenge | undefined;
  if (params.challenge_id) {
    target = otpChallenges.get(params.challenge_id);
  } else {
    // Match latest active challenge for this phone
    for (const c of otpChallenges.values()) {
      if (c.phone === params.phone && c.expires_at_ms >= nowMs) {
        target = c;
      }
    }
  }

  if (!target || target.phone !== params.phone) {
    return { ok: false, error: 'OTP challenge not found for phone number.' };
  }
  if (target.expires_at_ms < nowMs) {
    otpChallenges.delete(target.challenge_id);
    return { ok: false, error: 'OTP expired. Please request a new OTP.' };
  }
  target.attempts += 1;
  if (target.attempts > 5) {
    otpChallenges.delete(target.challenge_id);
    return { ok: false, error: 'Too many invalid OTP attempts.' };
  }

  const candidate = Buffer.from(hashOtp(params.otp, target.challenge_id), 'hex');
  const expected = Buffer.from(target.otp_hash, 'hex');
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
    return { ok: false, error: 'Invalid OTP code.' };
  }

  const merchantId = target.merchant_id;
  otpChallenges.delete(target.challenge_id);
  return { ok: true, merchant_id: merchantId };
}
