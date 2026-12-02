/**
 * Claude API proxy — BeeBuildz
 *
 * Security controls:
 *  1. Method guard — POST only
 *  2. Origin allowlist — rejects requests from unknown origins
 *  3. Input validation — only allowlisted fields forwarded to Anthropic
 *  4. Payload size limit — rejects bodies > 200 KB
 *  5. In-memory rate limiting — max 20 requests / minute per IP
 *  6. API key never exposed to client
 *  7. Signed-in users only — the caller's Supabase session token is verified
 *     server-side (the Origin header alone can be faked by any script)
 *  8. Model pinned server-side — callers can't pick a pricier model
 *  9. Per-user rate limit on top of the per-IP one
 */

// ── Auth (Supabase) ──────────────────────────────────────────────────────────
// Public project URL + anon key (the same values the browser ships with).
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://hzxizsmmmszsisutrkeq.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imh6eGl6c21tbXN6c2lzdXRya2VxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY3NTIzMDUsImV4cCI6MjA5MjMyODMwNX0.uHPleqJCjZ8Kfxv8QDlEy20LOl6VYVf3cX3cjZHXrNk';

async function verifyUser(authHeader) {
  const token = (authHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const user = await res.json();
    return user?.id ? user : null;
  } catch {
    return null;
  }
}

// ── Model + token limits ─────────────────────────────────────────────────────
const MODEL = 'claude-sonnet-4-6';   // the only model the app uses
const MAX_TOKENS = 8192;             // PDF program import needs the most

// ── Rate limiter (in-memory, per-Lambda-instance) ────────────────────────────
// Each Netlify function instance is isolated; this is best-effort protection
// against bursts within a single warm instance. For production-grade rate
// limiting, use Netlify Edge Functions or an external store (Redis/KV).
const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT_MAX       = 20;     // requests per window per IP
const USER_LIMIT_MAX       = 10;     // requests per window per signed-in user

const rateLimitMap = new Map(); // ip or user → { count, windowStart }

function isRateLimited(key, max = RATE_LIMIT_MAX) {
  const now = Date.now();
  const entry = rateLimitMap.get(key);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(key, { count: 1, windowStart: now });
    return false;
  }
  if (entry.count >= max) return true;
  entry.count++;
  return false;
}

// ── Origin allowlist ──────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  'https://viltrumgymtrainer.netlify.app',
  'https://www.viltrumgymtrainer.netlify.app',
  'https://beebuildz.netlify.app',       // alias / future custom domain
  'https://www.beebuildz.netlify.app',
];

function isAllowedOrigin(origin) {
  if (!origin) return false;
  // Allow localhost in development
  if (origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1')) return true;
  return ALLOWED_ORIGINS.includes(origin);
}

// ── Allowlisted request fields forwarded to Anthropic ────────────────────────
const ALLOWED_FIELDS = new Set(['max_tokens', 'system', 'messages', 'temperature']);

// ── Max payload size (200 KB) — raised from 32 KB to support PDF upload payloads ──
const MAX_BODY_BYTES = 204_800;

// ── Handler ───────────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  const origin = event.headers['origin'] || event.headers['Origin'] || '';
  const corsHeaders = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': isAllowedOrigin(origin) ? origin : '',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };

  // Handle CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders, body: '' };
  }

  // Method guard
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ error: { message: 'Method Not Allowed' } }) };
  }

  // Origin check
  if (!isAllowedOrigin(origin)) {
    return { statusCode: 403, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: { message: 'Forbidden' } }) };
  }

  // Rate limit by IP
  const clientIp = event.headers['x-forwarded-for']?.split(',')[0].trim() || 'unknown';
  if (isRateLimited(clientIp)) {
    return {
      statusCode: 429,
      headers: { ...corsHeaders, 'Retry-After': '60' },
      body: JSON.stringify({ error: { message: 'Too many requests — try again in a minute' } })
    };
  }

  // Signed-in users only
  const user = await verifyUser(event.headers['authorization'] || event.headers['Authorization']);
  if (!user) {
    return { statusCode: 401, headers: corsHeaders, body: JSON.stringify({ error: { message: 'Sign in to use the AI coach' } }) };
  }
  if (isRateLimited(`user:${user.id}`, USER_LIMIT_MAX)) {
    return {
      statusCode: 429,
      headers: { ...corsHeaders, 'Retry-After': '60' },
      body: JSON.stringify({ error: { message: 'Too many requests — try again in a minute' } })
    };
  }

  // Payload size guard
  const bodyLength = Buffer.byteLength(event.body || '', 'utf8');
  if (bodyLength > MAX_BODY_BYTES) {
    return { statusCode: 413, headers: corsHeaders, body: JSON.stringify({ error: { message: 'Payload too large' } }) };
  }

  // API key check — supports both env var names
  const apiKey = process.env.ANTHROPIC_API_KEY || process.env.Claude_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ error: { message: 'API not configured' } }) };
  }

  try {
    const raw = JSON.parse(event.body);

    // Strip unknown fields — only forward what Anthropic needs
    const sanitized = {};
    for (const field of ALLOWED_FIELDS) {
      if (raw[field] !== undefined) sanitized[field] = raw[field];
    }

    // Model is pinned here — whatever the caller sent is ignored
    sanitized.model = MODEL;

    // Token ceiling
    const asked = Number(sanitized.max_tokens) || 1024;
    sanitized.max_tokens = Math.max(1, Math.min(MAX_TOKENS, Math.trunc(asked)));

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(sanitized),
    });

    const data = await response.json();
    return { statusCode: response.status, headers: corsHeaders, body: JSON.stringify(data) };

  } catch (e) {
    return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ error: { message: 'Internal server error' } }) };
  }
};
