import type { LanguageCode, SimulatorParams, SimulatorResult, UserRole } from '../shared/types.ts';

// Strictly memory-only bearer session token (never persisted to localStorage)
let sessionToken: string | null = null;
let activePrincipal: { role: UserRole; actor_id: string; merchant_id?: string } = {
  role: 'merchant',
  actor_id: 'm_ramesh',
  merchant_id: 'm_ramesh',
};
let pendingAuthPromise: Promise<string> | null = null;

async function issueSession(role: UserRole, actor_id: string, merchant_id?: string): Promise<string> {
  const res = await fetch('/v1/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role, actor_id, ...(merchant_id ? { merchant_id } : {}) }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to establish session');
  }
  sessionToken = data.token;
  activePrincipal = data.principal;
  return sessionToken!;
}

async function ensureSession(): Promise<string> {
  if (sessionToken) return sessionToken;
  if (!pendingAuthPromise) {
    pendingAuthPromise = issueSession(
      activePrincipal.role,
      activePrincipal.actor_id,
      activePrincipal.merchant_id
    ).finally(() => {
      pendingAuthPromise = null;
    });
  }
  return pendingAuthPromise;
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const token = await ensureSession();
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options?.headers ?? {}),
    },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  switchSession: async (role: UserRole, actorId: string, merchantId?: string) => {
    const token = await issueSession(role, actorId, merchantId);
    return { token, principal: activePrincipal };
  },

  getPrincipal: () => activePrincipal,

  listMerchants: (params?: { band?: string; stress?: string; fraud?: string; featured?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.band) sp.set('band', params.band);
    if (params?.stress) sp.set('stress', params.stress);
    if (params?.fraud) sp.set('fraud', params.fraud);
    if (params?.featured) sp.set('featured', 'true');
    const q = sp.toString();
    return request<any>(`/v1/merchants${q ? `?${q}` : ''}`);
  },

  getMerchantLine: (id: string) => request<any>(`/v1/merchants/${id}/line`),
  getMerchantExplain: (id: string) => request<any>(`/v1/merchants/${id}/explain`),
  getMerchantDetail: (id: string) => request<any>(`/v1/merchants/${id}/detail`),
  getMerchantRepayments: (id: string) => request<any>(`/v1/merchants/${id}/repayments`),
  getMerchantLeakage: (id: string) => request<any>(`/v1/merchants/${id}/leakage`),

  evaluateOffer: (id: string) =>
    request<any>(`/v1/merchants/${id}/offer:evaluate`, { method: 'POST', body: JSON.stringify({}) }),

  recordConsent: (payload: {
    merchant_id: string;
    type: string;
    language: LanguageCode;
    text_version?: string;
    action?: 'grant' | 'revoke';
  }) => request<any>('/v1/consents', { method: 'POST', body: JSON.stringify(payload) }),

  previewDraw: (payload: { merchant_id: string; amount: number; language: LanguageCode }) =>
    request<any>('/v1/draws:preview', { method: 'POST', body: JSON.stringify(payload) }),

  acknowledgeKfsScroll: (kfsId: string, bodyHash?: string) =>
    request<any>(`/v1/kfs/${kfsId}/acknowledge-scroll`, {
      method: 'POST',
      body: JSON.stringify(bodyHash ? { body_hash: bodyHash } : {}),
    }),

  confirmDraw: (payload: {
    merchant_id: string;
    amount: number;
    kfs_id: string;
    consent_id: string;
  }) =>
    request<any>('/v1/draws', {
      method: 'POST',
      headers: { 'Idempotency-Key': `draw_${payload.kfs_id}` },
      body: JSON.stringify(payload),
    }),

  cancelCoolingOff: (drawId: string) =>
    request<any>(`/v1/draws/${drawId}/cancel-cooling-off`, { method: 'POST', body: JSON.stringify({}) }),

  earlyRepay: (merchantId: string, amount: number) =>
    request<any>(`/v1/merchants/${merchantId}/repay`, {
      method: 'POST',
      body: JSON.stringify({ amount }),
    }),

  declareClosedDays: (merchantId: string, payload: { start_date: string; end_date: string; reason: string }) =>
    request<any>(`/v1/merchants/${merchantId}/closed-days`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  respondHoliday: (merchantId: string, choice: 'accept' | 'continue' | 'talk_human', days = 5) =>
    request<any>(`/v1/merchants/${merchantId}/holiday-response`, {
      method: 'POST',
      body: JSON.stringify({ choice, days }),
    }),

  merchantChat: (merchantId: string, message: string, language: LanguageCode) =>
    request<any>(`/v1/merchants/${merchantId}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message, language }),
    }),

  // Lender / Ops (server derives decided_by/created_by/approved_by strictly from req.principal!)
  getPortfolioSummary: () => request<any>('/v1/portfolio/summary'),
  getCases: (status = 'all', kind = 'all') => request<any>(`/v1/cases?status=${status}&kind=${kind}`),
  decideCase: (caseId: string, decision: 'approved' | 'rejected' | 'resolved', comment: string) =>
    request<any>(`/v1/cases/${caseId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision, comment }),
    }),

  getFraudGraph: (merchantId: string) => request<any>(`/v1/fraud/graph/${merchantId}`),
  getPolicy: () => request<any>('/v1/policy'),
  proposePolicy: (yaml: string, change_summary: string) =>
    request<any>('/v1/policy/propose', {
      method: 'POST',
      body: JSON.stringify({ yaml, change_summary }),
    }),
  approvePolicy: (version: number) =>
    request<any>(`/v1/policy/${version}/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getAudit: (merchantId = 'all', traceId = '') => {
    const sp = new URLSearchParams();
    if (merchantId !== 'all') sp.set('merchant_id', merchantId);
    if (traceId) sp.set('trace_id', traceId);
    return request<any>(`/v1/audit?${sp.toString()}`);
  },

  getModelMonitoring: () => request<any>('/v1/models/monitoring'),

  runSimulation: (params: SimulatorParams) =>
    request<{ simulation: SimulatorResult; trace_id: string }>('/v1/simulate', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  triggerRainShock: (merchantId: string) =>
    request<any>(`/v1/demo/trigger-rain-shock/${merchantId}`, { method: 'POST', body: JSON.stringify({}) }),

  scanStress: (merchantId: string) =>
    request<any>('/v1/internal/stress/scan', {
      method: 'POST',
      body: JSON.stringify({ merchant_id: merchantId, run_agent: true }),
    }),

  testForbiddenTool: (merchantId: string, tool: string) =>
    request<any>(`/v1/demo/test-forbidden-tool/${merchantId}`, {
      method: 'POST',
      body: JSON.stringify({ tool }),
    }),

  runAcceptanceTests: () => request<any>('/v1/tests/acceptance'),
  resetDemo: () => request<any>('/v1/demo/reset', { method: 'POST', body: JSON.stringify({}) }),
};
