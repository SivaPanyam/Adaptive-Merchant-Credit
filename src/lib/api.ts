import type { LanguageCode, SimulatorParams, SimulatorResult } from '../shared/types.ts';

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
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

  acknowledgeKfsScroll: (kfsId: string) =>
    request<any>(`/v1/kfs/${kfsId}/acknowledge-scroll`, { method: 'POST', body: JSON.stringify({}) }),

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

  // Lender / Ops
  getPortfolioSummary: () => request<any>('/v1/portfolio/summary'),
  getCases: (status = 'all', kind = 'all') => request<any>(`/v1/cases?status=${status}&kind=${kind}`),
  decideCase: (caseId: string, decision: 'approved' | 'rejected' | 'resolved', comment: string, decided_by: string) =>
    request<any>(`/v1/cases/${caseId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision, comment, decided_by }),
    }),

  getFraudGraph: (merchantId: string) => request<any>(`/v1/fraud/graph/${merchantId}`),
  getPolicy: () => request<any>('/v1/policy'),
  proposePolicy: (yaml: string, change_summary: string, created_by: string) =>
    request<any>('/v1/policy/propose', {
      method: 'POST',
      body: JSON.stringify({ yaml, change_summary, created_by }),
    }),
  approvePolicy: (version: number, approved_by: string) =>
    request<any>(`/v1/policy/${version}/approve`, {
      method: 'POST',
      body: JSON.stringify({ approved_by }),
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

  // Demo helpers & acceptance tests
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
