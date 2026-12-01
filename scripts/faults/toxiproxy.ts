/**
 * Minimal client for the Toxiproxy HTTP API (https://github.com/Shopify/toxiproxy#http-api), used to
 * route the local stack's traffic through a fault proxy. Toxiproxy works at the TCP level, so each AWS
 * service it faults needs its own proxy listener; the fault scenarios themselves live in a follow-up.
 */

export interface Toxic {
  name: string;
  type: string;
  stream?: 'upstream' | 'downstream';
  toxicity?: number;
  attributes?: Record<string, number | string | boolean>;
}

export interface ToxiproxyOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}

export interface Toxiproxy {
  /** Create the proxy if absent. A repeat with the same upstream is a no-op; a different upstream throws. */
  ensureProxy(name: string, listen: string, upstream: string): Promise<void>;
  /** Add a toxic to a proxy. Throws if a toxic with that name is already active. */
  addToxic(proxy: string, toxic: Toxic): Promise<void>;
  /** Remove one toxic by name, leaving any others in place. */
  removeToxic(proxy: string, name: string): Promise<void>;
  /** Remove every toxic currently on a proxy. */
  removeToxics(proxy: string): Promise<void>;
  /** Enable all proxies and remove all toxics. */
  reset(): Promise<void>;
}

interface ProxyState {
  name: string;
  listen: string;
  upstream: string;
  enabled?: boolean;
}

export function createToxiproxy(
  { baseUrl = 'http://127.0.0.1:8474', fetch: fetchImpl = globalThis.fetch }: ToxiproxyOptions = {},
): Toxiproxy {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.search || base.hash) throw new Error('Toxiproxy base URL must be http(s), with no query or fragment');
  const root = (base.origin + base.pathname).replace(/\/$/, ''); // a trailing slash would make '//reset', which Toxiproxy redirects
  const enc = encodeURIComponent;

  async function request(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await fetchImpl(`${root}${path}`, {
        method,
        // A redirect is never followed: it comes back as a non-2xx answer and is reported with its status.
        redirect: 'manual',
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new Error(`${method} ${path} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  }

  // Every change Toxiproxy accepts answers 2xx; anything else carries the method, path and status.
  async function accepted(method: string, path: string, body?: unknown, res?: Response): Promise<Response> {
    res ??= await request(method, path, body);
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
    return res;
  }

  // Resolves true when the proxy exists with this upstream, false when absent, throws on another upstream.
  async function existing(name: string, upstream: string): Promise<boolean> {
    const path = `/proxies/${enc(name)}`;
    const res = await request('GET', path);
    if (res.status === 404) return false;
    // A listener bound to 0.0.0.0 may be reported back as [::], so only the upstream is compared.
    const proxy = (await (await accepted('GET', path, undefined, res)).json()) as ProxyState;
    if (proxy.upstream !== upstream) {
      throw new Error(`proxy "${name}" already exists with upstream "${proxy.upstream}", not "${upstream}"`);
    }
    return true;
  }

  return {
    async ensureProxy(name: string, listen: string, upstream: string): Promise<void> {
      if (await existing(name, upstream)) return;
      const res = await request('POST', '/proxies', { name, listen, upstream, enabled: true });
      // 409: another caller created it between the GET and the POST; accept it only with the same upstream.
      if (res.status === 409 && (await existing(name, upstream))) return;
      await accepted('POST', '/proxies', undefined, res);
    },

    async addToxic(proxy: string, toxic: Toxic): Promise<void> {
      const path = `/proxies/${enc(proxy)}/toxics`;
      const res = await request('POST', path, toxic);
      if (res.status === 409) throw new Error(`toxic "${toxic.name}" is already active on proxy "${proxy}"`);
      await accepted('POST', path, undefined, res);
    },

    async removeToxic(proxy: string, name: string): Promise<void> {
      await accepted('DELETE', `/proxies/${enc(proxy)}/toxics/${enc(name)}`);
    },

    async removeToxics(proxy: string): Promise<void> {
      const res = await accepted('GET', `/proxies/${enc(proxy)}/toxics`);
      const toxics = (await res.json()) as Toxic[];
      for (const toxic of toxics) {
        await accepted('DELETE', `/proxies/${enc(proxy)}/toxics/${enc(toxic.name)}`);
      }
    },

    async reset(): Promise<void> {
      await accepted('POST', '/reset');
    },
  };
}
