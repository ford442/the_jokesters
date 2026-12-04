export function sanitizeNetworkUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return '[invalid URL redacted]';
  }
}

export function sanitizeNetworkText(value: string): string {
  return value.replace(/\b(?:https?|wss?):\/\/[^\s"'<>`\\]+/gi, sanitizeNetworkUrl);
}

export function sanitizeEvidence(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeNetworkText(value);
  if (Array.isArray(value)) return value.map(sanitizeEvidence);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitizeEvidence(entry)]));
  }
  return value;
}
