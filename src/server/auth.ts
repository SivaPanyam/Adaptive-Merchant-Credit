import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import type { UserRole } from '../shared/types.ts';

export interface AuthPrincipal {
  actor_id: string;
  role: UserRole;
  merchant_id?: string;
  exp: number;
}

export interface AuthenticatedRequest extends Request {
  principal?: AuthPrincipal;
}

// Signing secret from environment or ephemeral runtime 256-bit key
const SESSION_SIGNING_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
    ? process.env.SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');

export function signSessionToken(payload: Omit<AuthPrincipal, 'exp'>, ttlSeconds = 7200): string {
  const full: AuthPrincipal = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(full), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): AuthPrincipal | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as AuthPrincipal;
    if (!parsed.actor_id || !parsed.role || parsed.exp < Math.floor(Date.now() / 1000)) {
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
 * - 'compliance_reader' is strictly read-only (never allowed on write routes).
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
