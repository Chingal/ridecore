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
  async function request(method: string, path: string, body?: unknown): Promise<Response> {
    try {
      return await fetchImpl(`${baseUrl}${path}`, {
        method,
        redirect: 'error',
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new Error(`${method} ${path} failed: ${(cause as Error).message}`, { cause });
    }
  }

  // Every change Toxiproxy accepts answers 2xx; anything else carries the method, path and status.
  async function accepted(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await request(method, path, body);
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
    return res;
  }

  return {
    async ensureProxy(name: string, listen: string, upstream: string): Promise<void> {
      const res = await request('GET', `/proxies/${name}`);
      if (res.ok) {
        // A listener bound to 0.0.0.0 may be reported back as [::], so only the upstream is compared.
        const existing = (await res.json()) as ProxyState;
        if (existing.upstream !== upstream) {
          throw new Error(`proxy "${name}" already exists with upstream "${existing.upstream}", not "${upstream}"`);
        }
        return;
      }
      if (res.status !== 404) throw new Error(`GET /proxies/${name} -> ${res.status}`);
      await accepted('POST', '/proxies', { name, listen, upstream, enabled: true });
    },

    async addToxic(proxy: string, toxic: Toxic): Promise<void> {
      const res = await request('POST', `/proxies/${proxy}/toxics`, toxic);
      if (res.status === 409) throw new Error(`toxic "${toxic.name}" is already active on proxy "${proxy}"`);
      if (!res.ok) throw new Error(`POST /proxies/${proxy}/toxics -> ${res.status}`);
    },

    async removeToxics(proxy: string): Promise<void> {
      const res = await accepted('GET', `/proxies/${proxy}/toxics`);
      const toxics = (await res.json()) as Toxic[];
      for (const toxic of toxics) {
        await accepted('DELETE', `/proxies/${proxy}/toxics/${toxic.name}`);
      }
    },

    async reset(): Promise<void> {
      await accepted('POST', '/reset');
    },
  };
}
