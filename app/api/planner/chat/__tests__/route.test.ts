/**
 * Unit tests for POST /api/planner/chat — the AI-cost guard block.
 *
 * Covers the hardening added for #547/#548/#549/#550:
 *   - #549 runtime kill-switch: PLANNER_CHAT_ENABLED=false → 503 before any work.
 *   - #547 per-IP daily sub-cap: a drained IP gets 429 even with a fresh bb_sid.
 *   - #550 alerting: a distinct log line when the GLOBAL budget (vs a throttle) denies.
 *
 * Mocks the planner engine + ratelimit so no Gemini/Redis/Prisma is touched.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  sessionLimitMock,
  anonLimitMock,
  perIpLimitMock,
  budgetLimitMock,
  breakerStateMock,
  upstreamFailMock,
  upstreamSuccessMock,
  usageMock,
  sessionIdMock,
  chatEnabledMock,
  getEnvMock,
  captureMock,
  warnMock,
  infoMock,
  streamEventsMock,
  providerOrderMock,
  breakerForMock,
  claudeBreaker,
  groqBreaker,
  llmUsageMock,
  providerHasKeyMock,
  streamHooksRef,
} = vi.hoisted(() => ({
  sessionLimitMock: vi.fn(async () => ({ allowed: true, remaining: 9, retryAfter: 0 })),
  anonLimitMock: vi.fn(async () => ({ allowed: true, remaining: 2, retryAfter: 0 })),
  perIpLimitMock: vi.fn(async () => ({ allowed: true, remaining: 49, retryAfter: 0 })),
  budgetLimitMock: vi.fn(async () => ({ allowed: true, remaining: 999, retryAfter: 0 })),
  breakerStateMock: vi.fn(async () => ({ open: false, retryAfter: 0 })),
  upstreamFailMock: vi.fn(async () => {}),
  upstreamSuccessMock: vi.fn(async () => {}),
  usageMock: vi.fn(async () => ({ callUsd: 0, dailyInputTokens: 0, dailyOutputTokens: 0, dailyUsd: 0 })),
  sessionIdMock: vi.fn<() => string | null>(() => 'sess-1'),
  chatEnabledMock: vi.fn<() => boolean>(() => true),
  getEnvMock: vi.fn<() => { PLANNER_CHAT_ENABLED: boolean }>(),
  captureMock: vi.fn(),
  warnMock: vi.fn(),
  infoMock: vi.fn(),
  // S6: events the mocked router yields (default none → done-only) + configured provider order.
  streamEventsMock: vi.fn<() => unknown[]>(() => []),
  providerOrderMock: vi.fn<() => string[]>(() => ['gemini', 'groq']),
  // #853: route chọn breaker theo providerOrder()[0]. 'gemini' → các mock alias cũ (breakerStateMock…).
  breakerForMock: vi.fn(),
  claudeBreaker: {
    breakerState: vi.fn(async () => ({ open: false, retryAfter: 0 })),
    recordUpstreamFailure: vi.fn(async () => {}),
    recordUpstreamSuccess: vi.fn(async () => {}),
  },
  // #829: groq breaker riêng để test gate per-provider (primary mở + fallback đóng).
  groqBreaker: {
    breakerState: vi.fn(async () => ({ open: false, retryAfter: 0 })),
    recordUpstreamFailure: vi.fn(async () => {}),
    recordUpstreamSuccess: vi.fn(async () => {}),
  },
  llmUsageMock: vi.fn(async () => ({ callUsd: 0, dailyInputTokens: 0, dailyOutputTokens: 0, dailyUsd: 0 })),
  // #829: mirror prod — gemini + claude có key, groq KHÔNG.
  providerHasKeyMock: vi.fn((p: string) => p !== 'groq'),
  // #829: hooks route tiêm vào router (lần gọi streamChat gần nhất).
  streamHooksRef: {
    current: null as null | {
      skip?: ReadonlySet<string>;
      onUpstreamFailure?: (p: string) => Promise<void>;
      onSuccess?: (p: string) => Promise<void>;
    },
  },
}));

vi.mock('@/lib/ratelimit', () => ({
  plannerChatRatelimit: { limit: sessionLimitMock },
  plannerChatAnonRatelimit: { limit: anonLimitMock },
  plannerChatDailyPerIp: { limit: perIpLimitMock },
  plannerDailyBudget: { limit: budgetLimitMock },
  plannerBreakerFor: breakerForMock,
  recordGeminiUsage: usageMock,
  recordLlmUsage: llmUsageMock,
  BREAKER_COOLDOWN_SEC: 60,
}));

vi.mock('@/lib/analytics', () => ({
  sessionIdFromRequest: () => sessionIdMock(),
}));

vi.mock('@/lib/config', () => ({
  getEnv: () => getEnvMock(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { warn: warnMock, info: infoMock },
}));

vi.mock('@/lib/observability', () => ({
  captureException: captureMock,
}));

// Planner engine: sanitizeHistory passes through; streamChat yields a done-only stream so
// the happy path returns a 200 SSE without any real Gemini call.
vi.mock('@/trip-planner/lib/planner', () => ({
  sanitizeHistory: (h: unknown) => h,
  redactTurns: (h: unknown) => h,
  streamChat: async function* (_h: unknown, _l: unknown, hooks: typeof streamHooksRef.current) {
    streamHooksRef.current = hooks;
    yield* streamEventsMock(); // default [] → route sends 'done' and closes
  },
  providerOrder: () => providerOrderMock(),
  providerHasKey: (p: string) => providerHasKeyMock(p),
  getStore: vi.fn(),
  pickByVibe: vi.fn(),
  // #606: carry `code` so the route's upstream-vs-local classification is testable.
  ParseIntentError: class extends Error {
    code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = 'ParseIntentError';
      this.code = code;
    }
  },
  CityDataUnavailableError: class extends Error {},
}));

import { POST } from '../route';
import { ParseIntentError } from '@/trip-planner/lib/planner';
import { NextRequest } from 'next/server';

function makeRequest(headers?: Record<string, string>): NextRequest {
  return new NextRequest('http://localhost/api/planner/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ history: [{ role: 'user', text: 'gợi ý Đà Lạt' }] }),
  });
}

beforeEach(() => {
  sessionLimitMock.mockResolvedValue({ allowed: true, remaining: 9, retryAfter: 0 });
  anonLimitMock.mockResolvedValue({ allowed: true, remaining: 2, retryAfter: 0 });
  perIpLimitMock.mockResolvedValue({ allowed: true, remaining: 49, retryAfter: 0 });
  budgetLimitMock.mockResolvedValue({ allowed: true, remaining: 999, retryAfter: 0 });
  breakerStateMock.mockResolvedValue({ open: false, retryAfter: 0 });
  upstreamFailMock.mockReset();
  upstreamSuccessMock.mockReset();
  usageMock.mockReset();
  sessionIdMock.mockReturnValue('sess-1');
  chatEnabledMock.mockReturnValue(true);
  getEnvMock.mockReset();
  getEnvMock.mockImplementation(() => ({ PLANNER_CHAT_ENABLED: chatEnabledMock() }));
  captureMock.mockReset();
  warnMock.mockReset();
  infoMock.mockReset();
  streamEventsMock.mockReturnValue([]);
  providerOrderMock.mockReturnValue(['gemini', 'groq']);
  breakerForMock.mockReset();
  breakerForMock.mockImplementation((p: string) =>
    p === 'claude'
      ? claudeBreaker
      : p === 'groq'
        ? groqBreaker
        : {
            breakerState: breakerStateMock,
            recordUpstreamFailure: upstreamFailMock,
            recordUpstreamSuccess: upstreamSuccessMock,
          },
  );
  for (const b of [claudeBreaker, groqBreaker]) {
    Object.values(b).forEach((m) => m.mockClear());
    b.breakerState.mockResolvedValue({ open: false, retryAfter: 0 });
  }
  breakerStateMock.mockClear();
  llmUsageMock.mockReset();
  providerHasKeyMock.mockImplementation((p: string) => p !== 'groq');
  streamHooksRef.current = null;
});

describe('POST /api/planner/chat — kill-switch (#549)', () => {
  it('returns 503 when PLANNER_CHAT_ENABLED is false, before touching the limiters', async () => {
    chatEnabledMock.mockReturnValue(false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    // PR-1: `reason` cho client (chatErrorCopy) chọn copy degrade + cờ Thử lại.
    expect(await res.json()).toEqual({ error: 'PLANNER_CHAT_DISABLED', reason: 'disabled' });
    // No budget consumed while disabled.
    expect(budgetLimitMock).not.toHaveBeenCalled();
    expect(sessionLimitMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/planner/chat — body-size guard (413)', () => {
  it('rejects an oversized body by Content-Length before parsing or touching the limiters', async () => {
    // In prod the inbound request carries Content-Length; undici doesn't populate it for an
    // in-memory body, so set it explicitly to simulate a >32KB upload.
    const huge = makeRequest();
    huge.headers.set('content-length', String(40 * 1024));
    const res = await POST(huge);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });
    // Guarded before any rate-limit / budget work.
    expect(sessionLimitMock).not.toHaveBeenCalled();
    expect(budgetLimitMock).not.toHaveBeenCalled();
    expect(streamEventsMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ max: 32 * 1024 }),
      'planner.chat.denied.too_large',
    );
  });
});

describe('POST /api/planner/chat — per-IP sub-cap (#547)', () => {
  it('denies with 429 when the per-IP daily bucket is exhausted (fresh bb_sid does not help)', async () => {
    perIpLimitMock.mockResolvedValue({ allowed: false, remaining: 0, retryAfter: 1234 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('1234');
    // PR-1: body carries the denying bucket as `reason` so the client shows the right degrade copy.
    expect((await res.json()).reason).toBe('per-ip-daily');
    // The global budget must NOT be consumed once the per-IP cap already denied.
    expect(budgetLimitMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ denier: 'per-ip-daily' }),
      'planner.chat.denied.rate_limited',
    );
  });
});

describe('POST /api/planner/chat — per-session / anon-IP throttles', () => {
  it('denies with 429 reason=session when the per-session bucket is exhausted', async () => {
    sessionLimitMock.mockResolvedValue({ allowed: false, remaining: 0, retryAfter: 7 });
    perIpLimitMock.mockClear();
    budgetLimitMock.mockClear();
    const res = await POST(makeRequest());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('7');
    expect((await res.json()).reason).toBe('session');
    // Denied at the session throttle → neither the per-IP nor the global bucket is consumed.
    expect(perIpLimitMock).not.toHaveBeenCalled();
    expect(budgetLimitMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ denier: 'session' }),
      'planner.chat.denied.rate_limited',
    );
  });

  it('denies with 429 reason=anon-ip when there is no session and the anon bucket is exhausted', async () => {
    sessionIdMock.mockReturnValue(null);
    anonLimitMock.mockResolvedValue({ allowed: false, remaining: 0, retryAfter: 11 });
    sessionLimitMock.mockClear();
    budgetLimitMock.mockClear();
    const res = await POST(makeRequest());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('11');
    expect((await res.json()).reason).toBe('anon-ip');
    // Anonymous path uses the anon limiter, never the session one.
    expect(sessionLimitMock).not.toHaveBeenCalled();
    expect(budgetLimitMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ denier: 'anon-ip' }),
      'planner.chat.denied.rate_limited',
    );
  });
});

describe('POST /api/planner/chat — circuit-breaker (#552)', () => {
  it('returns 503 without consuming the budget when the breaker is open', async () => {
    breakerStateMock.mockResolvedValue({ open: true, retryAfter: 45 });
    sessionLimitMock.mockClear();
    budgetLimitMock.mockClear();
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'UPSTREAM_UNAVAILABLE', reason: 'breaker' });
    expect(res.headers.get('Retry-After')).toBe('45');
    // A doomed call must not burn the daily budget nor the per-session throttle.
    expect(budgetLimitMock).not.toHaveBeenCalled();
    expect(sessionLimitMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ retryAfter: 45 }),
      'planner.chat.breaker.open',
    );
  });
});

describe('POST /api/planner/chat — breaker-trip scope (#606)', () => {
  // The stream throws by having the mocked streamChat generator throw on first pull
  // (yield* streamEventsMock() — a throwing impl propagates out before any yield).
  const throwFromStream = (err: unknown) =>
    streamEventsMock.mockImplementation(() => {
      throw err;
    });

  async function postAndRead(): Promise<string> {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200); // failures degrade to a 200 SSE error frame, never a raw 500
    const text = await res.text();
    expect(text).toContain('event: error');
    expect(text).toContain('fallbackHref');
    return text;
  }

  it("TRUE upstream (code='upstream'): route does NOT record itself — router hook owns it (#829, no double count)", async () => {
    throwFromStream(new ParseIntentError('Gemini HTTP 503', 'upstream'));
    await postAndRead();
    expect(upstreamFailMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'upstream' }));
  });

  it("bad_json (model junk, service UP) does NOT trip the breaker", async () => {
    throwFromStream(new ParseIntentError('unparseable model output', 'bad_json'));
    await postAndRead();
    expect(upstreamFailMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'bad_json' }));
  });

  it("no_key (config) does NOT trip the breaker", async () => {
    throwFromStream(new ParseIntentError('GEMINI_API_KEY chưa cấu hình', 'no_key'));
    const text = await postAndRead();
    expect(upstreamFailMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'no_key' }));
    expect(text).toContain('Chưa cấu hình khoá Gemini'); // no_key keeps its distinct copy
  });

  it('a LOCAL bug (non-ParseIntentError) does NOT trip the breaker, tagged code=local', async () => {
    throwFromStream(new Error('bug in sanitizeHistory'));
    await postAndRead();
    expect(upstreamFailMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'local' }));
  });
});

describe('POST /api/planner/chat — alerting (#550)', () => {
  it('logs a distinct line when the GLOBAL budget denies', async () => {
    budgetLimitMock.mockResolvedValue({ allowed: false, remaining: 0, retryAfter: 60 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(429);
    expect((await res.json()).reason).toBe('global-budget');
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({ denier: 'global-budget' }),
      'planner.chat.denied.budget_exhausted',
    );
  });

  it('allows a healthy request through to the SSE stream (200) with no denial log', async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    expect(warnMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/planner/chat — env-config crash → graceful SSE (Mục B)', () => {
  it('turns a pre-stream getEnv() throw into a 200 SSE error frame with fallbackHref + Sentry, not a raw 500', async () => {
    getEnvMock.mockImplementation(() => {
      throw new Error('Environment configuration error:\nSTORAGE_STUB must be false in production');
    });
    budgetLimitMock.mockClear();
    const res = await POST(makeRequest());
    // graceful, not a raw 500
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: error');
    // fallbackHref carried so the client can offer the manual (non-AI) flow
    expect(text).toContain('fallbackHref');
    expect(text).toContain('/tro-ly-du-lich?manual=1');
    // observability: tagged as env_config so it is distinguishable from upstream/no_key
    expect(captureMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ route: 'planner/chat', code: 'env_config' }),
    );
    // a config crash must not burn the daily budget
    expect(budgetLimitMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/planner/chat — provider frame carries server-computed isFallback (S6)', () => {
  const providerFrame = (text: string) => {
    const line = text.split('\n').find((l, i, arr) => l.startsWith('data:') && arr[i - 1] === 'event: provider');
    return JSON.parse(line!.slice('data:'.length));
  };

  it('isFallback=false when the streamed provider is the configured primary', async () => {
    providerOrderMock.mockReturnValue(['gemini', 'groq']);
    streamEventsMock.mockReturnValue([{ kind: 'provider', id: 'gemini', model: 'gemini-x' }]);
    const text = await (await POST(makeRequest())).text();
    // `model` is deliberately NOT forwarded to the client (info-leak) — only id + isFallback.
    const frame = providerFrame(text);
    expect(frame).toEqual({ id: 'gemini', isFallback: false });
    expect(frame).not.toHaveProperty('model');
  });

  it('isFallback=true when the streamed provider differs from the configured primary', async () => {
    providerOrderMock.mockReturnValue(['groq', 'gemini']);
    streamEventsMock.mockReturnValue([{ kind: 'provider', id: 'gemini', model: 'gemini-x' }]);
    const text = await (await POST(makeRequest())).text();
    expect(providerFrame(text)).toEqual({ id: 'gemini', isFallback: true });
  });
});

describe('POST /api/planner/chat — PLANNER_EVAL_MODE (planner-conv-eval harness)', () => {
  afterEach(() => {
    delete process.env.PLANNER_EVAL_MODE;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL;
  });

  const drainAll = () => {
    breakerStateMock.mockResolvedValue({ open: true, retryAfter: 60 });
    for (const m of [sessionLimitMock, anonLimitMock, perIpLimitMock, budgetLimitMock])
      m.mockResolvedValue({ allowed: false, remaining: 0, retryAfter: 99 });
  };

  it('non-prod: bypasses breaker + every limiter/budget → 200 SSE, limiters never consulted', async () => {
    process.env.PLANNER_EVAL_MODE = '1';
    drainAll();
    for (const m of [sessionLimitMock, anonLimitMock, perIpLimitMock, budgetLimitMock, breakerStateMock]) m.mockClear();
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    for (const m of [sessionLimitMock, anonLimitMock, perIpLimitMock, budgetLimitMock, breakerStateMock])
      expect(m).not.toHaveBeenCalled();
  });

  it('Vercel preview also ignores the flag', async () => {
    process.env.PLANNER_EVAL_MODE = '1';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    drainAll();
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
  });

  it('real production ignores the flag → limiters still deny', async () => {
    process.env.PLANNER_EVAL_MODE = '1';
    process.env.VERCEL_ENV = 'production';
    drainAll();
    const res = await POST(makeRequest());
    expect(res.status).toBe(503); // breaker open → refused before limiters
  });
});

describe('POST /api/planner/chat — breaker + usage theo provider (#853)', () => {
  const usageEv = { kind: 'usage', inputTokens: 100, outputTokens: 20, totalTokens: 120, thoughtsTokens: 0 };

  it('default gemini primary: breaker gemini (alias cũ) + usage qua recordGeminiUsage', async () => {
    streamEventsMock.mockReturnValue([{ kind: 'provider', id: 'gemini', model: 'g' }, usageEv]);
    await (await POST(makeRequest())).text();
    expect(breakerForMock).toHaveBeenCalledWith('gemini');
    expect(breakerStateMock).toHaveBeenCalled();
    // #829: route không tự reset — success qua hook router, map đúng breaker gemini (alias cũ).
    expect(upstreamSuccessMock).not.toHaveBeenCalled();
    await streamHooksRef.current!.onSuccess!('gemini');
    expect(upstreamSuccessMock).toHaveBeenCalledTimes(1);
    expect(usageMock).toHaveBeenCalledWith(100, 20);
    expect(llmUsageMock).not.toHaveBeenCalled();
    expect(budgetLimitMock).toHaveBeenCalledWith('planner-gemini:global');
  });

  it('claude primary: gate + success + usage đi breaker/counter claude, KHÔNG đụng gemini', async () => {
    providerOrderMock.mockReturnValue(['claude', 'gemini']);
    breakerStateMock.mockClear();
    streamEventsMock.mockReturnValue([{ kind: 'provider', id: 'claude', model: 'c' }, usageEv]);
    await (await POST(makeRequest())).text();
    expect(breakerForMock).toHaveBeenCalledWith('claude');
    expect(claudeBreaker.breakerState).toHaveBeenCalled();
    await streamHooksRef.current!.onSuccess!('claude');
    expect(claudeBreaker.recordUpstreamSuccess).toHaveBeenCalledTimes(1);
    expect(upstreamSuccessMock).not.toHaveBeenCalled();
    expect(llmUsageMock).toHaveBeenCalledWith('claude', 100, 20);
    expect(usageMock).not.toHaveBeenCalled();
    // Budget request-count vẫn 1 bucket global (giữ key — không reset counter prod).
    expect(budgetLimitMock).toHaveBeenCalledWith('planner-gemini:global');
  });

  it('claude primary: onUpstreamFailure hook maps each provider to ITS breaker (route records nothing itself)', async () => {
    providerOrderMock.mockReturnValue(['claude', 'gemini']);
    streamEventsMock.mockImplementation(() => {
      throw new ParseIntentError('Claude HTTP 529', 'upstream');
    });
    await (await POST(makeRequest())).text();
    expect(claudeBreaker.recordUpstreamFailure).not.toHaveBeenCalled();
    await streamHooksRef.current!.onUpstreamFailure!('claude');
    expect(claudeBreaker.recordUpstreamFailure).toHaveBeenCalledTimes(1);
    expect(upstreamFailMock).not.toHaveBeenCalled();
    await streamHooksRef.current!.onUpstreamFailure!('gemini');
    expect(upstreamFailMock).toHaveBeenCalledTimes(1);
  });

  it('#829: claude breaker open + gemini closed → no 503, router skips claude', async () => {
    providerOrderMock.mockReturnValue(['claude', 'gemini']);
    claudeBreaker.breakerState.mockResolvedValue({ open: true, retryAfter: 30 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    await res.text();
    expect([...streamHooksRef.current!.skip!]).toEqual(['claude']);
    expect(budgetLimitMock).toHaveBeenCalled();
  });

  it('#829: claude + gemini both open → 503 breaker, Retry-After = soonest close', async () => {
    providerOrderMock.mockReturnValue(['claude', 'gemini']);
    claudeBreaker.breakerState.mockResolvedValue({ open: true, retryAfter: 30 });
    breakerStateMock.mockResolvedValue({ open: true, retryAfter: 12 });
    budgetLimitMock.mockClear();
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'UPSTREAM_UNAVAILABLE', reason: 'breaker' });
    expect(res.headers.get('Retry-After')).toBe('12');
    expect(budgetLimitMock).not.toHaveBeenCalled();
  });

  it('#829: default gemini open + groq closed but NO key → still 503 (no skip into a certain no_key)', async () => {
    breakerStateMock.mockResolvedValue({ open: true, retryAfter: 40 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('40');
  });

  it('#829: default gemini open + groq keyed + closed → 200, skip gemini', async () => {
    breakerStateMock.mockResolvedValue({ open: true, retryAfter: 40 });
    providerHasKeyMock.mockReturnValue(true);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    await res.text();
    expect([...streamHooksRef.current!.skip!]).toEqual(['gemini']);
  });

  it('#829: no breaker open → empty skip; every provider in order is gated once', async () => {
    providerOrderMock.mockReturnValue(['claude', 'gemini']);
    await (await POST(makeRequest())).text();
    expect(streamHooksRef.current!.skip!.size).toBe(0);
    expect(claudeBreaker.breakerState).toHaveBeenCalledTimes(1);
    expect(breakerStateMock).toHaveBeenCalledTimes(1);
  });

  it('groq served (fallback): usage priced as groq, not gemini', async () => {
    streamEventsMock.mockReturnValue([{ kind: 'provider', id: 'groq', model: 'q' }, usageEv]);
    await (await POST(makeRequest())).text();
    expect(llmUsageMock).toHaveBeenCalledWith('groq', 100, 20);
    expect(usageMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/planner/chat — unsupported-city guard on slots frame (#721)', () => {
  const events = (text: string) =>
    text.split('\n\n').filter(Boolean).map((f) => {
      const ev = f.split('\n').find((l) => l.startsWith('event:'))!.slice(6).trim();
      const data = f.split('\n').find((l) => l.startsWith('data:'))!.slice(5).trim();
      return { ev, data: JSON.parse(data) };
    });

  it('supported city: slots frame passes through unchanged, no noop, no warn', async () => {
    streamEventsMock.mockReturnValue([{ kind: 'slots', partial: { dia_diem: 'hue', days: 3 }, dropped: 0 }]);
    const fr = events(await (await POST(makeRequest())).text());
    expect(fr.find((f) => f.ev === 'slots')?.data).toEqual({ partial: { dia_diem: 'hue', days: 3 } });
    expect(fr.some((f) => f.ev === 'noop')).toBe(false);
    expect(warnMock).not.toHaveBeenCalledWith(expect.anything(), 'planner.chat.unsupported_city_slots');
  });

  it('unsupported city: whole slots frame suppressed (days too) → noop, structured warn without PII', async () => {
    streamEventsMock.mockReturnValue([
      { kind: 'provider', id: 'gemini', model: 'g' },
      { kind: 'slots', partial: { days: 2, adults: 3 }, dropped: 1, badCity: true },
    ]);
    const fr = events(await (await POST(makeRequest())).text());
    expect(fr.some((f) => f.ev === 'slots')).toBe(false);
    expect(fr.map((f) => f.ev).slice(-2)).toEqual(['noop', 'done']);
    expect(warnMock).toHaveBeenCalledWith(
      { provider: 'gemini', droppedSlots: ['days', 'adults'] },
      'planner.chat.unsupported_city_slots',
    );
  });

  it('bad trich + a valid action in the same turn: valid frame kept, bad one dropped, no noop', async () => {
    streamEventsMock.mockReturnValue([
      { kind: 'slots', partial: { days: 2 }, dropped: 1, badCity: true },
      { kind: 'slots', partial: { adults: 4 }, dropped: 0 },
    ]);
    const fr = events(await (await POST(makeRequest())).text());
    expect(fr.filter((f) => f.ev === 'slots').map((f) => f.data)).toEqual([{ partial: { adults: 4 } }]);
    expect(fr.some((f) => f.ev === 'noop')).toBe(false);
  });
});
