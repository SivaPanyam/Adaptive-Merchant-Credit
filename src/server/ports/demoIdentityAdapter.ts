import { signSessionToken, verifySessionToken, verifyStaffCredentials } from '../auth.ts';
import type { IdentityPort, IdentityPrincipal } from './types.ts';

/**
 * Thin IdentityPort adapter wrapping existing standalone demo auth (auth.ts).
 * Used ONLY in demo/standalone mode; embedded deployments inject the host's IdentityPort.
 */
export function createDemoIdentityPort(opts: { demoMode: boolean }): IdentityPort {
  return {
    async authenticate(credentials) {
      if (credentials.host_token) {
        const principal = await this.verifyToken(credentials.host_token);
        if (!principal) {
          return { ok: false, status: 401, error: 'Invalid or expired session token.' };
        }
        return { ok: true, principal, token: credentials.host_token };
      }
      if (!credentials.actor_id) {
        return { ok: false, status: 400, error: 'actor_id is required.' };
      }
      const verified = verifyStaffCredentials(
        credentials.actor_id,
        { password: credentials.password, mock_sso_id: credentials.mock_sso_id },
        opts.demoMode
      );
      if (!verified.ok) return verified;

      const token = signSessionToken(
        {
          actor_id: verified.staff.actor_id,
          role: verified.staff.role,
        },
        1800
      );
      const parsed = verifySessionToken(token)!;
      return {
        ok: true,
        token,
        principal: {
          actor_id: parsed.actor_id,
          role: parsed.role,
          expires_at_iso: new Date(parsed.exp * 1000).toISOString(),
        },
      };
    },

    async verifyToken(token: string): Promise<IdentityPrincipal | null> {
      const parsed = verifySessionToken(token);
      if (!parsed) return null;
      return {
        actor_id: parsed.actor_id,
        role: parsed.role,
        merchant_id: parsed.merchant_id,
        impersonated_by: parsed.impersonated_by,
        expires_at_iso: new Date(parsed.exp * 1000).toISOString(),
      };
    },

    resolveMerchantId(principal: IdentityPrincipal): string | null {
      return principal.role === 'merchant' ? principal.merchant_id ?? principal.actor_id : null;
    },
  };
}
