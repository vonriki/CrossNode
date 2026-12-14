/**
 * Why a Hermes Agent (`hermes acp`) probe, model catalog read, or turn stalled or was rejected.
 * `null` means the cause could not be established, so callers keep their generic reason.
 */
export type HermesFailure =
  | 'NETWORK_UNREACHABLE'
  | 'AUTHENTICATION_REQUIRED'
  | 'HERMES_RATE_LIMITED'
  | 'CONFIGURATION_ERROR'
  | null;

const NETWORK =
  /\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ERR_TLS_[A-Z0-9_]+|ERR_SSL_[A-Z0-9_]+)\b|fetch failed|getaddrinfo\s+[^\n]*?(?:ENOTFOUND|EAI_AGAIN)|socket hang up|network is unreachable|connection refused|connection reset(?: by peer)?|no route to host|TLS handshake|proxyconnect|Client\.Timeout exceeded|unable to verify the first certificate|self[- ]signed certificate|connectex|dns error|timed out|wsarecv:[^\n]*?(?:forcibly closed|aborted|reset|timed out)|ConnectError|ReadTimeout|APIConnectionError/i;

const RATE_LIMIT =
  /rate[- ]?limit(?:ed|ing)?|usage limit reached|quota exceeded|too many requests|\bHTTP\s*429\b|\b429\b.*(?:too many|limit|quota)|RateLimitError/i;

const AUTH =
  /hermes (?:login|setup|model)|\bAUTH_REQUIRED\b|not (?:logged|signed) in|unauthenticated|invalid_grant|invalid api[- ]?key|api[- ]?key (?:is )?(?:missing|invalid|required)|(?:login|sign[- ]?in|authentication) (?:is )?required|please (?:log|sign) ?in|no (?:valid )?credentials|no configured provider|token (?:has )?expired|401 Unauthorized|\bHTTP\s*401\b|\bunauthorized\b|AuthenticationError/i;

const CONFIG =
  /config\.yaml|invalid config(?:uration)?|unknown (?:option|flag|argument|subcommand)|unexpected argument|unsupported model|cannot switch to|model [^.\n]{1,120}?(?:not found|not advertised|unavailable|unsupported|invalid)|invalid params|No module named ['"]?acp['"]?|agent-client-protocol/i;

export function classifyHermesText(text: string): HermesFailure {
  if (!text) return null;
  if (NETWORK.test(text)) return 'NETWORK_UNREACHABLE';
  if (RATE_LIMIT.test(text)) return 'HERMES_RATE_LIMITED';
  if (AUTH.test(text)) return 'AUTHENTICATION_REQUIRED';
  if (CONFIG.test(text)) return 'CONFIGURATION_ERROR';
  return null;
}

/** ACP reserves -32000 for "authentication required". */
export function classifyHermesRpcError(cause: unknown): HermesFailure {
  if (!cause || typeof cause !== 'object') return null;
  const { code, rpcCode, message, data } = cause as {
    code?: unknown;
    rpcCode?: unknown;
    message?: unknown;
    data?: unknown;
  };
  if (code === -32000 || rpcCode === -32000 || code === 'AUTHENTICATION_REQUIRED') {
    return 'AUTHENTICATION_REQUIRED';
  }
  if (code === 'NETWORK_UNREACHABLE') return 'NETWORK_UNREACHABLE';
  if (code === 'HERMES_RATE_LIMITED') return 'HERMES_RATE_LIMITED';
  if (
    code === 'CONFIGURATION_ERROR' ||
    code === 'MODEL_UNAVAILABLE' ||
    code === -32602 ||
    rpcCode === -32602
  ) {
    return 'CONFIGURATION_ERROR';
  }
  const parts: string[] = [];
  if (typeof message === 'string') parts.push(message);
  if (typeof data === 'string') parts.push(data);
  else if (data && typeof data === 'object') {
    try {
      parts.push(JSON.stringify(data));
    } catch {
      // ignore non-serializable data
    }
  }
  return classifyHermesText(parts.join('\n'));
}
