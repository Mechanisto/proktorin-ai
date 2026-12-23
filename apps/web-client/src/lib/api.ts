function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function getSameOriginWsUrl(): string {
  if (typeof window === "undefined") return "";
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}`;
}

// Defaults to same-origin ("") for Vercel multi-service deployment and `vercel dev`.
// Override with NEXT_PUBLIC_* only when running services on separate hosts/ports.
export const API_URL = stripTrailingSlash(process.env.NEXT_PUBLIC_API_URL || "");

export function getApiWsUrl(): string {
  if (process.env.NEXT_PUBLIC_API_WS_URL) {
    return stripTrailingSlash(process.env.NEXT_PUBLIC_API_WS_URL);
  }
  return getSameOriginWsUrl();
}

export function getAiWsUrl(): string {
  if (process.env.NEXT_PUBLIC_AI_WS_URL) {
    return stripTrailingSlash(process.env.NEXT_PUBLIC_AI_WS_URL);
  }
  return getSameOriginWsUrl();
}

export async function apiFetch<T = any>(
  path: string,
  options: RequestInit = {},
  token?: string | null
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };
  if (!(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const authToken =
    token ?? (typeof window !== "undefined" ? localStorage.getItem("proctor_token") : null);
  if (authToken) {
    headers["Authorization"] = `Bearer ${authToken}`;
  }

  const res = await fetch(`${API_URL}${path}`, { ...options, headers });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const err = await res.json();
      detail = err.detail || detail;
    } catch {
      // ignore json parse error
    }
    throw new Error(detail);
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}
