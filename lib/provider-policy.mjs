// Provider intelligence and fallback policy.
//
// WARP Kit never invents credentials or silently switches to another provider.
// Fallback is only possible when the user explicitly configures an allowlist in
// warp-kit state (`providerFallback: { enabled: true, models: [...] }`); the
// default returns no fallback and callers must wait for a documented reset
// window or stop retrying. Error classification is conservative: unknown shapes
// are never treated as a quota limit or as success.
//
// A network/egress IP change is never treated as a provider quota reset.

export const QUOTA_TYPE_RE =
  /^provider\.(free-limit|quota|go-limit|chatgpt-limit|chatgpt-workspace-limit)$/;
export const QUOTA_TEXT_RE =
  /FreeUsageLimitError|BudgetLimitError|GoUsageLimitError|free usage limit|usage limit reached|spend limit for this model|quota exceeded/i;
const AUTH_TEXT_RE =
  /invalid api key|invalid_api_key|unauthorized|authentication failed|incorrect api key|permission denied/i;
const BILLING_TEXT_RE = /billing|payment required|insufficient (?:credit|balance|funds)|account suspended/i;
const DNS_TEXT_RE = /ENOTFOUND|EAI_AGAIN|getaddrinfo|name or service not known|temporary failure in name resolution/i;
const TLS_TEXT_RE = /CERT_|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS|SSL routines|certificate/i;
const TIMEOUT_TEXT_RE = /ETIMEDOUT|ESOCKETTIMEDOUT|request timed out|timed out|timeout/i;
const NETWORK_TEXT_RE =
  /ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|network is unreachable|fetch failed|socket hang up/i;
const MAX_RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_RETRY_AFTER_MS = 1000;

function scalarText(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function nestedErrorText(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return scalarText(value);
  return [
    scalarText(value.message),
    scalarText(value.type),
    scalarText(value.code),
    scalarText(value.responseBody),
    scalarText(value.body),
  ].filter(Boolean).join(' ');
}

export function providerErrorText(error) {
  if (!error || typeof error !== 'object') return String(error == null ? '' : error);
  const data = error.data && typeof error.data === 'object' && !Array.isArray(error.data)
    ? error.data
    : null;
  const response = error.response && typeof error.response === 'object' ? error.response : null;
  const responseData = response && response.data && typeof response.data === 'object'
    ? response.data
    : null;
  const body = response && response.body != null
    ? String(response.body)
    : error.body != null ? String(error.body) : '';
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  return [
    scalarText(error.message),
    scalarText(error.type),
    body,
    scalarText(error.code),
    scalarText(cause && cause.code),
    scalarText(cause && cause.message),
    nestedErrorText(cause),
    scalarText(data && (data.message || data.responseBody)),
    nestedErrorText(data && data.error),
    nestedErrorText(responseData),
  ].filter(Boolean).join(' ');
}

export function providerType(error) {
  if (!error || typeof error !== 'object') return '';
  const data = error.data && typeof error.data === 'object' ? error.data : null;
  const dataError = data && data.error && typeof data.error === 'object' ? data.error : null;
  const response = error.response && typeof error.response === 'object' ? error.response : null;
  const responseData = response && response.data && typeof response.data === 'object'
    ? response.data
    : null;
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  for (const value of [
    error.type,
    data && data.type,
    dataError && dataError.type,
    responseData && responseData.type,
    cause && cause.type,
  ]) {
    const text = scalarText(value).trim();
    if (text) return text;
  }
  return '';
}

export function providerStatus(error) {
  if (!error || typeof error !== 'object') return null;
  const data = error.data && typeof error.data === 'object' ? error.data : null;
  const response = error.response && typeof error.response === 'object' ? error.response : null;
  const cause = error.cause && typeof error.cause === 'object' ? error.cause : null;
  for (const value of [
    error.status,
    error.statusCode,
    response && response.status,
    response && response.statusCode,
    cause && cause.status,
    data && data.statusCode,
    data && data.status,
  ]) {
    if (value != null && value !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name);
      if (value != null) return String(value);
    } catch (_) {}
  }
  if (typeof headers === 'object') {
    const wanted = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted && value != null) {
        return Array.isArray(value) ? String(value[0]) : String(value);
      }
    }
  }
  return null;
}

// Parse an HTTP Retry-After value (delta-seconds or HTTP-date). Returns null
// for missing/invalid values; past dates resolve to 0ms (retry allowed now).
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    const ms = Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
    return { raw, ms, until: now + ms, source: 'delta-seconds' };
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  const ms = Math.max(0, Math.min(MAX_RETRY_AFTER_MS, parsed - now));
  return { raw, ms, until: now + ms, source: 'http-date' };
}

function retryAfterFromJsonBody(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const data = JSON.parse(trimmed);
    if (!data || typeof data !== 'object') return null;
    for (const obj of [data, data.error, data.response]) {
      if (!obj || typeof obj !== 'object') continue;
      for (const key of ['retry-after', 'retry_after', 'retryAfter', 'retryAfterSeconds']) {
        if (obj[key] != null) return obj[key];
      }
    }
  } catch (_) {}
  return null;
}

// Extract Retry-After from common provider error shapes without logging or
// retaining any credentials that might be in unrelated headers/body fields.
export function extractRetryAfter(error, now = Date.now()) {
  if (!error || typeof error !== 'object') return null;
  const headerSources = [
    error.headers,
    error.response && error.response.headers,
    error.cause && error.cause.headers,
    error.responseHeaders,
    error.meta && error.meta.headers,
  ];
  for (const headers of headerSources) {
    const value = headerValue(headers, 'retry-after');
    if (value != null) {
      const parsed = parseRetryAfter(value, now);
      if (parsed) return { ...parsed, from: 'header' };
    }
  }
  const bodyText = error.response && error.response.body != null
    ? String(error.response.body)
    : error.body != null ? String(error.body)
      : error.data && typeof error.data === 'object' && error.data.responseBody != null
        ? String(error.data.responseBody)
        : providerErrorText(error);
  const bodyValue = retryAfterFromJsonBody(bodyText);
  if (bodyValue != null) {
    const parsed = parseRetryAfter(bodyValue, now);
    if (parsed) return { ...parsed, from: 'body' };
  }
  // Some SDK error wrappers flatten headers into the message text. Accept a
  // numeric Retry-After/retry_after token there as a last resort.
  const textMatch = providerErrorText(error).match(
    /\bretry[-_ ]?after["']?\s*[:=]\s*["']?([0-9]+(?:\.[0-9]+)?)/i,
  );
  if (textMatch) {
    const parsed = parseRetryAfter(textMatch[1], now);
    if (parsed) return { ...parsed, from: 'message' };
  }
  for (const key of ['retryAfter', 'retryAfterMs']) {
    if (error[key] != null) {
      if (key === 'retryAfterMs' && Number.isFinite(Number(error[key])) && Number(error[key]) >= 0) {
        const ms = Math.min(MAX_RETRY_AFTER_MS, Math.round(Number(error[key])));
        return { raw: String(error[key]), ms, until: now + ms, source: 'error-field', from: 'error' };
      }
      const parsed = parseRetryAfter(error[key], now);
      if (parsed) return { ...parsed, from: 'error' };
    }
  }
  return null;
}

export function isQuotaError(error) {
  if (!error) return false;
  const type = providerType(error);
  const text = providerErrorText(error);
  return QUOTA_TYPE_RE.test(type)
    || QUOTA_TEXT_RE.test(text)
    || providerStatus(error) === 402;
}

export function classifyProviderError(error, now = Date.now()) {
  const empty = {
    kind: 'unknown',
    reason: 'unknown',
    quota: false,
    retryable: false,
    status: null,
    type: '',
    retryAfterMs: null,
    retryAfterUntil: null,
    retryAfterRaw: null,
  };
  if (!error || typeof error !== 'object') return empty;
  const type = providerType(error);
  const status = providerStatus(error);
  const text = providerErrorText(error);
  const retryAfter = extractRetryAfter(error, now);
  const out = (kind, reason, retryable, quota = false) => ({
    kind,
    reason,
    quota,
    retryable,
    status,
    type,
    retryAfterMs: retryAfter ? retryAfter.ms : null,
    retryAfterUntil: retryAfter ? retryAfter.until : null,
    retryAfterRaw: retryAfter ? retryAfter.raw : null,
  });

  // Billing / payment failures are distinct from free-tier quota exhaustion
  // and are never retried automatically (a new IP cannot fix them).
  if (status === 402) return out('billing', 'payment_required', false);
  if (isQuotaError(error)) {
    return out('quota', 'quota_exhausted', false, true);
  }
  if (BILLING_TEXT_RE.test(text)) return out('billing', 'billing', false);
  if (status === 401 || status === 403 || AUTH_TEXT_RE.test(text) || /auth/i.test(type)) {
    return out('auth', status === 403 ? 'forbidden' : 'authentication', false);
  }
  if (status === 429 || /rate[-_ ]?limit/i.test(type) || /too many requests/i.test(text)) {
    return out('rate_limit', 'rate_limit', true);
  }
  if (status != null && status >= 500 && status < 600) {
    const reason = status === 500 ? 'internal_server_error'
      : status === 502 ? 'bad_gateway'
        : status === 503 ? 'service_unavailable'
          : status === 504 ? 'gateway_timeout'
            : 'server_error';
    return out('server', reason, true);
  }
  if (status === 408 || TIMEOUT_TEXT_RE.test(text)) {
    return out('timeout', 'timeout', true);
  }
  if (DNS_TEXT_RE.test(text)) return out('network', 'dns', true);
  if (TLS_TEXT_RE.test(text)) return out('network', 'tls', false);
  if (NETWORK_TEXT_RE.test(text)) return out('network', 'network', true);
  if (status != null && status >= 400 && status < 500) return out('client', 'client', false);
  return out('unknown', 'unknown', false);
}

// Only returns a fallback model when the user explicitly opted in and listed
// that exact model. The caller is responsible for actually using it.
export function resolveAuthorizedFallback(state, currentModel) {
  const policy = state && typeof state === 'object' ? state.providerFallback : null;
  if (!policy || policy.enabled !== true || !Array.isArray(policy.models)) return null;
  const current = typeof currentModel === 'string' ? currentModel.trim() : '';
  for (const entry of policy.models) {
    const model = typeof entry === 'string' ? entry.trim() : '';
    if (!model || model === current) continue;
    if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(model)) return model;
  }
  return null;
}

export function isAuthorizedFallbackModel(state, model) {
  const value = String(model || '').trim();
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value)) return false;
  const policy = state && typeof state === 'object' ? state.providerFallback : null;
  if (!policy || policy.enabled !== true || !Array.isArray(policy.models)) return false;
  return policy.models.some((entry) => String(entry || '').trim() === value);
}

export function retryDelayMs(classification, opts = {}) {
  const now = opts.now == null ? Date.now() : Number(opts.now);
  const minMs = Math.max(0, Number(opts.minMs == null ? MIN_RETRY_AFTER_MS : opts.minMs) || 0);
  const maxMs = Math.max(minMs, Number(opts.maxMs == null ? 24 * 60 * 60 * 1000 : opts.maxMs) || 0);
  const cls = classification || classifyProviderError(null, now);
  if (cls.retryAfterUntil != null) {
    const remaining = Math.max(0, cls.retryAfterUntil - now);
    return Math.max(minMs, Math.min(maxMs, remaining));
  }
  const fallback = cls.kind === 'quota'
    ? Number(opts.quotaCooldownMs == null ? 15 * 60 * 1000 : opts.quotaCooldownMs)
    : cls.kind === 'rate_limit'
      ? Number(opts.rateLimitCooldownMs == null ? 60 * 1000 : opts.rateLimitCooldownMs)
      : Number(opts.defaultCooldownMs == null ? 30 * 1000 : opts.defaultCooldownMs);
  if (!cls.retryable && cls.kind !== 'quota') return 0;
  return Math.max(minMs, Math.min(maxMs, Number.isFinite(fallback) ? fallback : minMs));
}
