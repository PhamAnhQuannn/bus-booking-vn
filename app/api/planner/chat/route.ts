/**
 * POST /api/planner/chat — trợ lý hội thoại (Phase G, v2 streaming).
 *
 * Body: { history: {role:'user'|'model', text}[] }. Trả SSE:
 *   token   {text}                       — prose model stream dần
 *   options {slot, options[], allowCustom}— hỏi thêm, chips bấm nhanh
 *   status  {phase}                       — 'planning' quanh engine
 *   result  {params, href}               — lịch dựng từ engine, link /lich-trinh
 *   error   {message, fallbackHref}       — 429/quota/no_key/env -> fallback thủ công (Mục C)
 *   done
 *
 * LLM KHÔNG chọn/bịa địa điểm — mọi place từ KB qua engine. CSRF + rate-limit ở proxy.ts.
 * Key Gemini đọc server-side trong parseIntent, KHÔNG ra client.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { type NextRequest } from 'next/server';
import {
  streamChat,
  providerOrder,
  providerHasKey,
  sanitizeHistory,
  redactTurns,
  ParseIntentError,
  getStore,
  pickByVibe,
  CityDataUnavailableError,
  type ChatTurn,
  type DestinationSuggestion,
  type ProviderId,
} from '@/trip-planner/lib/planner';
import {
  plannerChatRatelimit,
  plannerChatAnonRatelimit,
  plannerChatDailyPerIp,
  plannerDailyBudget,
  plannerBreakerFor,
  recordGeminiUsage,
  recordLlmUsage,
  BREAKER_COOLDOWN_SEC,
} from '@/lib/ratelimit';
import { clientIp } from '@/lib/core/http/clientIp';
import { isLocalEvalHarnessAllowed } from '@/lib/core/config/deployTier';
import { sessionIdFromRequest } from '@/lib/analytics';
import { captureException } from '@/lib/observability';
import { getEnv } from '@/lib/config';
import { logger } from '@/lib/logger';
import type { ChatErrorReason } from '@/trip-planner/lib/planner/chatErrorCopy';

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Đường thoát hiểm không-AI khi chat lỗi: client đọc fallbackHref trong error frame để bật
// nút "Tự chọn lịch trình" (luồng chip tất định → /api/planner/itinerary, không cần Gemini/getEnv).
const FALLBACK_HREF = '/tro-ly-du-lich?manual=1';

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
} as const;

// Một khung SSE `error` (HTTP 200) cho lỗi PRE-STREAM (vd getEnv throw): biến 500 trần thành
// bong bóng lỗi có kiểm soát + kèm fallbackHref, để client hiện thông báo + nút thủ công thay vì
// nuốt request. Client parse `event: error` giống hệt nhánh lỗi trong stream.
function preStreamError(message: string): Response {
  return new Response(sse('error', { message, fallbackHref: FALLBACK_HREF }), {
    status: 200,
    headers: SSE_HEADERS,
  });
}

export async function POST(req: NextRequest): Promise<Response> {
  // Latency instrumentation: mốc t0 tại entry để đo breakdown startup (preflight Redis + Gemini
  // TTFT) — 1 dòng `planner.chat.latency` phát khi ĐÃ MỞ được stream (done/lỗi trong stream). Các
  // short-circuit trước stream (kill-switch/body hỏng/breaker/ratelimit/getEnv throw) KHÔNG log dòng
  // này — chúng đã có `planner.chat.denied.*`/`breaker.open` riêng. Xem thêm 'planner.chat.usage'.
  const t0 = performance.now();
  try {
    // Runtime kill-switch (#549): shut off the paid Gemini chat instantly during a cost/abuse
    // incident without unsetting GEMINI_API_KEY + redeploying. 503 before any work or body parse.
    if (!getEnv().PLANNER_CHAT_ENABLED) {
      // reason: client (chatErrorCopy) chọn copy "tạm nghỉ" + KHÔNG gợi Thử lại (retry vô ích khi tắt).
      return new Response(JSON.stringify({ error: 'PLANNER_CHAT_DISABLED', reason: 'disabled' satisfies ChatErrorReason }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '3600' },
      });
    }

    // Body-size guard: reject an oversized payload by Content-Length BEFORE req.json()
    // buffers + parses it. Legit bodies are tiny (≤8 turns × 2000 chars ≈ 16KB); anything
    // past 32KB is abuse or a bug. (A chunked request without Content-Length slips this
    // header check, but Vercel still caps the request body at its platform limit ~4.5MB.)
    const MAX_BODY_BYTES = 32 * 1024;
    const contentLength = Number(req.headers.get('content-length') ?? 0);
    if (contentLength > MAX_BODY_BYTES) {
      logger.warn({ contentLength, max: MAX_BODY_BYTES }, 'planner.chat.denied.too_large');
      return new Response(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const body = (await req.json().catch(() => null)) as { history?: unknown; locale?: unknown } | null;
    // i18n (P3b): the assistant replies in English when the UI locale is 'en'; any
    // other value (or absent) keeps the default Vietnamese. Only the reply prose is
    // affected — city/vibe codes and the KB data stay Vietnamese.
    const locale: 'vi' | 'en' = body?.locale === 'en' ? 'en' : 'vi';
    const raw = Array.isArray(body?.history) ? body.history : [];
    const history: ChatTurn[] = raw
      .filter(
        (t): t is ChatTurn =>
          !!t &&
          ((t as ChatTurn).role === 'user' || (t as ChatTurn).role === 'model') &&
          typeof (t as ChatTurn).text === 'string',
      )
      .slice(-8)
      .map((t) => ({
        role: t.role,
        text: t.text.slice(0, 2000),
        // Chỉ model-turn mang chữ ký; sanitizeHistory sẽ verify + drop turn giả bên dưới.
        ...(t.role === 'model' && typeof t.sig === 'string' ? { sig: t.sig } : {}),
      }));

    if (history.length === 0 || history[history.length - 1].role !== 'user') {
      return new Response(JSON.stringify({ error: 'Thiếu nội dung tin nhắn' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Rate-limit BEFORE the (paid, uncapped) Gemini call. The generic 60/min/IP edge
    // limit in proxy.ts is too loose for an LLM stream — tighten per session, then check
    // the global daily Gemini budget so no single caller can exhaust the free-tier quota.
    const ip = clientIp(req.headers);

    // Eval harness (planner-conv-eval): PLANNER_EVAL_MODE=1 bỏ breaker + mọi limiter/budget để runner
    // Playwright chạy hàng nghìn lượt từ 1 IP local. KHÔNG BAO GIỜ hiệu lực ở prod thật (đọc fresh mỗi
    // request); chi phí eval chặn ở eval-proxy (ledger), không ở đây.
    const evalMode = process.env.PLANNER_EVAL_MODE === '1' && isLocalEvalHarnessAllowed();

    // #853/#829: breaker PER-PROVIDER (`planner-<provider>:*`; gemini = đúng instance alias cũ, key y hệt).
    // Router bỏ qua provider có breaker mở (skip) và tự ghi fail/success lên breaker của provider từng
    // attempt — route KHÔNG ghi nữa (tránh double-count). Route chỉ 503 khi KHÔNG còn provider phục vụ được.
    const order = providerOrder();
    const tBeforeBreaker = performance.now();
    // Circuit-breaker (#552): during a 429/5xx storm, short-circuit to 503 WITHOUT calling the LLM
    // or consuming the budget — checked before the budget bucket so doomed calls don't burn the daily
    // quota. Fail-open (breakerState returns closed on Redis error) so a blip can't wedge the assistant
    // shut; the fail-closed plannerDailyBudget stays the cost backstop.
    const states = evalMode
      ? order.map(() => ({ open: false, retryAfter: 0 }))
      : await Promise.all(order.map((p) => plannerBreakerFor(p).breakerState()));
    const skip = new Set(order.filter((_, i) => states[i].open));
    // Provider chưa có key (prod default: groq) KHÔNG tính là "phục vụ được" — skip sang nó chỉ ra no_key.
    // Không provider nào mở → đi tiếp như cũ (kể cả không key nào → route hiện copy no_key).
    const servable = order.filter((p) => !skip.has(p) && providerHasKey(p));
    if (skip.size > 0 && servable.length === 0) {
      // Retry-After = provider mở sớm nhất hết cooldown.
      const retryAfter = Math.min(...states.filter((st) => st.open).map((st) => st.retryAfter || BREAKER_COOLDOWN_SEC));
      logger.warn({ retryAfter, ip, skipped: [...skip] }, 'planner.chat.breaker.open');
      // reason: 'breaker' — upstream đang bão 429/5xx, cooldown ngắn → copy "tạm nghỉ" + CHO Thử lại sau.
      return new Response(JSON.stringify({ error: 'UPSTREAM_UNAVAILABLE', reason: 'breaker' satisfies ChatErrorReason }), {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(retryAfter),
        },
      });
    }

    const tAfterBreaker = performance.now();
    const sessionId = sessionIdFromRequest(req);
    const rl = evalMode
      ? { allowed: true, remaining: Infinity, retryAfter: 0 }
      : sessionId
        ? await plannerChatRatelimit.limit(`planner-chat:${sessionId}`)
        : await plannerChatAnonRatelimit.limit(`planner-chat-anon:${ip}`);
    // Per-IP DAILY sub-cap (#547) — bb_sid is attacker-mintable, so the per-session throttle
    // above can be rotated away; this caps any single IP at 50/day so no one IP drains the whole
    // global budget. Checked before the global bucket so a drained IP doesn't consume it.
    const perIp = rl.allowed && !evalMode
      ? await plannerChatDailyPerIp.limit(`planner-gemini-ip:${ip}`)
      : null;
    // #853: GIỮ 1 bucket global `planner-gemini:global` cho MỌI provider — đây là backstop ĐẾM REQUEST/ngày
    // (fail-closed), không phải $ per-provider (đó là recordLlmUsage). Đổi tên key = reset counter đang chạy +
    // gãy dashboard; nhãn "gemini" là lịch sử, sức chứa vẫn theo PLANNER_GEMINI_DAILY_MAX.
    const budget = rl.allowed && perIp?.allowed
      ? await plannerDailyBudget.limit('planner-gemini:global')
      : null;
    if (!rl.allowed || (perIp && !perIp.allowed) || (budget && !budget.allowed)) {
      // Which bucket denied — a distinct line for the GLOBAL budget so quota exhaustion is
      // greppable/alertable, vs the per-session/IP throttles which just mean one caller is noisy.
      const denier: ChatErrorReason = budget && !budget.allowed
        ? 'global-budget'
        : perIp && !perIp.allowed
          ? 'per-ip-daily'
          : sessionId
            ? 'session'
            : 'anon-ip';
      const retryAfter = budget && !budget.allowed
        ? budget.retryAfter
        : perIp && !perIp.allowed
          ? perIp.retryAfter
          : rl.retryAfter;
      logger.warn(
        { denier, retryAfter, ip },
        denier === 'global-budget'
          ? 'planner.chat.denied.budget_exhausted'
          : 'planner.chat.denied.rate_limited',
      );
      // reason = bucket đã chặn: 'global-budget'/'per-ip-daily' (hết lượt HÔM NAY → copy hết-quota, KHÔNG
      // Thử lại) vs 'session'/'anon-ip' (gửi nhanh → copy chờ-chút, CHO Thử lại). Client map ở chatErrorCopy.
      return new Response(JSON.stringify({ error: 'TOO_MANY_REQUESTS', reason: denier }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(retryAfter),
          'X-RateLimit-Remaining': '0',
        },
      });
    }

    const tAfterRl = performance.now();
    // Chống history-injection: chỉ tin model-turn có chữ ký hợp lệ (server đã ký ở lượt trước).
    // Turn `role:'model'` client bịa (không/sai chữ ký) bị DROP trước khi vào Gemini contents.
    // Redact PII (email/SĐT/CCCD/tên tự khai) khỏi user-turn TRƯỚC khi ra LLM (Groq/Gemini/Claude —
    // cross-border). 1 choke point → phủ cả 3 provider. Model-turn giữ nguyên (chữ ký HMAC).
    const safeHistory = redactTurns(sanitizeHistory(history));
    const tAfterSanitize = performance.now();

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: string, data: unknown) =>
          controller.enqueue(encoder.encode(sse(event, data)));
        // TTFT = t0 → event ĐẦU TIÊN yield ra khỏi streamChat (đo được ở đây vì route đã consume
        // generator). ttft − preflight ≈ Gemini time-to-first-token. Xem plan latency instrumentation.
        let firstEventAt: number | null = null;
        // PR-8: provider thật + tổng enum bịa (out-of-enum RAW) turn này. outOfEnumCount = tín hiệu
        // mis-extract per-provider — must-have TRƯỚC flip (không thấy trong log = KHÔNG flip). Xem plan F3.
        let provider: ProviderId | null = null;
        let providerModel: string | null = null;
        let outOfEnumCount = 0;
        const logLatency = (error: boolean) => {
          const end = performance.now();
          // camelCase để đồng bộ họ log `planner.chat.*` (inputTokens/dailyInputTokens/retryAfter/denier).
          // error:true dùng warn (như breaker.open/denied.*) → lọc được theo level cho alerting.
          logger[error ? 'warn' : 'info'](
            {
              setupMs: Math.round(tBeforeBreaker - t0), // getEnv + json parse + validate + clientIp
              breakerMs: Math.round(tAfterBreaker - tBeforeBreaker), // Redis: circuit-breaker read
              ratelimitMs: Math.round(tAfterRl - tAfterBreaker), // Redis: rate + per-ip + budget buckets
              sanitizeMs: Math.round(tAfterSanitize - tAfterRl), // HMAC verify history (CPU)
              preflightMs: Math.round(tAfterSanitize - t0), // tổng trước khi mở stream Gemini
              ttftMs: firstEventAt !== null ? Math.round(firstEventAt - t0) : null,
              streamMs: firstEventAt !== null ? Math.round(end - firstEventAt) : null,
              totalMs: Math.round(end - t0),
              provider, // PR-8: gemini | groq | claude (null nếu turn hỏng trước khi provider khai)
              providerModel,
              outOfEnumCount, // PR-8: tổng enum bịa RAW turn này (0 = sạch); canary theo dõi per-provider
              error,
            },
            'planner.chat.latency',
          );
        };
        try {
          // Extract-only: chỉ TRÍCH ràng buộc (prose + slots). Client TẤT ĐỊNH lo hỏi thêm + dựng lịch
          // qua /api/planner/itinerary → chip = $0, /chat chỉ chạy cho free-text.
          // M2: model gọi trich (slots) HOẶC goi_y_vibe (suggest) → hành động. KHÔNG gọi function nào
          // (từ chối thành phố ngoài danh sách / lạc đề / chào hỏi) → phát 'noop' để client GIỮ lịch
          // hiện tại thay vì bóc slot từ chữ user rồi dựng đè (vd "Đổi sang Hội An 2 ngày" → giữ lịch cũ).
          let sawAction = false;
          for await (const ev of streamChat(safeHistory, locale, {
            skip,
            onUpstreamFailure: (p) => plannerBreakerFor(p).recordUpstreamFailure(),
            onSuccess: (p) => plannerBreakerFor(p).recordUpstreamSuccess(),
          })) {
            if (ev.kind === 'provider') {
              // PR-8: adapter khai provider NGAY khi kết nối OK (trước token model) → log + client badge.
              // KHÔNG tính vào TTFT: provider phát lúc nhận header, đo nó = che latency model nghĩ/token đầu
              // (gate F1/F6 theo dõi time-to-first-TOKEN thật) → firstEventAt set ở event nội-dung đầu tiên.
              provider = ev.id;
              providerModel = ev.model;
              // isFallback tính SERVER-SIDE (nguồn sự thật = providerOrder()[0], cùng env PLANNER_LLM_PRIMARY
              // router đọc) → client chỉ render badge, KHÔNG so với bản sao NEXT_PUBLIC_ (S6: lệch env → badge sai).
              // KHÔNG gửi `model` (vd 'claude-haiku-4-5') ra client — info-leak; badge chỉ cần `id`. Model giữ
              // server-side ở `providerModel` cho log latency.
              send('provider', { id: ev.id, isFallback: ev.id !== providerOrder()[0] });
              continue;
            }
            if (firstEventAt === null) firstEventAt = performance.now();
            if (ev.kind === 'token') {
              send('token', { text: ev.text });
            } else if (ev.kind === 'slots') {
              if (ev.badCity) {
                // #721: model CÃI prompt, gọi trich cho thành phố NGOÀI allowlist → chặn CẢ frame (days/adults…
                // đi kèm là của chuyến bị từ chối; client còn tự bóc lại từ chữ nên bỏ riêng dia_diem KHÔNG đủ).
                // Không set sawAction → cuối lượt phát 'noop' → client giữ lịch cũ y như nhánh từ chối prose (#720).
                outOfEnumCount += ev.dropped ?? 0;
                logger.warn({ provider, droppedSlots: Object.keys(ev.partial) }, 'planner.chat.unsupported_city_slots');
                continue;
              }
              sawAction = true;
              outOfEnumCount += ev.dropped ?? 0;
              send('slots', { partial: ev.partial });
            } else if (ev.kind === 'sig') {
              // Chữ ký prose lượt này → client lưu, echo lại lượt sau để server verify.
              send('sig', { tag: ev.tag });
            } else if (ev.kind === 'suggest') {
              sawAction = true;
              // mode discovery: LLM chỉ phát vibe slug — TÊN điểm lấy từ KB server-side (không LLM bịa).
              let items: DestinationSuggestion[] = [];
              try {
                const store = await getStore(ev.dia_diem);
                items = pickByVibe(store, ev.vibe).map((p) => ({
                  id: p.id,
                  name: p.name,
                  vibes: p.vibes ?? [],
                  address: p.address,
                  map_url: p.map_url,
                  region_id: p.region_id ?? null,
                }));
              } catch (e) {
                // city chưa hỗ trợ HOẶC lỗi tạm (S3/network/parse) -> danh sách rỗng, KHÔNG sập stream.
                if (!(e instanceof CityDataUnavailableError)) console.error('planner vibe lookup failed', e);
              }
              send('suggestions', { vibe: ev.vibe, dia_diem: ev.dia_diem, items });
            } else if (ev.kind === 'usage') {
              // #553: real token usage Gemini returned this turn → daily $ accounting + a per-turn
              // log line ops can aggregate. recordGeminiUsage fails open, so it never breaks the stream.
              // #853: counter + bảng giá theo provider THẬT phục vụ lượt này (`planner-claude:*`, Groq $0) —
              // Gemini (hoặc chưa khai provider) giữ alias recordGeminiUsage → key `planner-gemini:*` y hệt cũ.
              const acct = provider && provider !== 'gemini'
                ? await recordLlmUsage(provider, ev.inputTokens, ev.outputTokens)
                : await recordGeminiUsage(ev.inputTokens, ev.outputTokens);
              logger.info(
                {
                  inputTokens: ev.inputTokens,
                  outputTokens: ev.outputTokens,
                  totalTokens: ev.totalTokens,
                  thoughtsTokens: ev.thoughtsTokens, // thinking-model: token "suy nghĩ" ẩn trước token đầu (nguồn latency); 0 = không thinking
                  callUsd: acct.callUsd,
                  dailyInputTokens: acct.dailyInputTokens,
                  dailyOutputTokens: acct.dailyOutputTokens,
                  dailyUsd: acct.dailyUsd,
                },
                'planner.chat.usage',
              );
            }
          }
          if (!sawAction) send('noop', {}); // M2: không hành động → client giữ lịch hiện tại (không dựng đè)
          send('done', {});
          logLatency(false);
        } catch (err) {
          // #606: classify the failure. ParseIntentError.code ∈ {no_key, upstream, bad_json}; anything
          // else that escapes here is a LOCAL bug (e.g. a throw in sanitizeHistory/send), NOT Gemini.
          const code: 'no_key' | 'upstream' | 'bad_json' | 'local' =
            err instanceof ParseIntentError ? err.code : 'local';
          const noKey = code === 'no_key';
          // #552/#606/#829: breaker accounting lives in the router (onUpstreamFailure hook, per provider,
          // ONLY code==='upstream'). Recording here too would double-count the final error.
          // Surface the failure — this is the one paid upstream (Gemini); without this the
          // route is blind to quota-exhaustion / 5xx storms until users complain.
          captureException(err, { route: 'planner/chat', code });
          // fallbackHref: luồng thủ công (Mục C) chạy được kể cả khi Gemini/no_key hỏng.
          send('error', {
            message: noKey
              ? 'Chưa cấu hình khoá Gemini trên server.'
              : 'Trợ lý đang bận, bạn thử nhắn lại sau nhé.',
            fallbackHref: FALLBACK_HREF,
          });
          logLatency(true);
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, { headers: SSE_HEADERS });
  } catch (err) {
    // Lỗi PRE-STREAM (trước khi mở stream) — điển hình getEnv() throw khi thiếu env prod-required
    // trên `next start`/prod cấu hình lệch. Trước đây ném ra 500 TRẦN (ngoài mọi try/catch) → client
    // chỉ thấy res không OK → "đang bận" mà không có Sentry/fallback. Giờ: 1 khung SSE error graceful.
    captureException(err, { route: 'planner/chat', code: 'env_config' });
    return preStreamError('Trợ lý đang bận, bạn thử nhắn lại sau nhé.');
  }
}
