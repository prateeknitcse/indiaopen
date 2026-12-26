// Optional separate API origin (e.g. Cloudflare Workers backend when frontend is hosted on Vercel).
// When VITE_API_URL is unset, requests stay same-origin (Express/Docker/Render single deploy).
const rawBase = (import.meta.env.VITE_API_URL as string | undefined)?.trim() ?? '';
const apiBase = rawBase.replace(/\/+$/, '');

export function apiUrl(path: string): string {
  if (!apiBase || /^https?:\/\//i.test(path)) return path;
  return `${apiBase}${path.startsWith('/') ? path : `/${path}`}`;
}

export function wsUrl(path: string): string {
  if (apiBase) {
    const wsBase = apiBase.replace(/^http/i, 'ws');
    return `${wsBase}${path.startsWith('/') ? path : `/${path}`}`;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${path.startsWith('/') ? path : `/${path}`}`;
}
