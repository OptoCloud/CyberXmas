// Every outbound request goes through here: no redirects, a timeout, a User-Agent,
// and bounded response bodies.
import { readBoundedText } from '#lib/util/stream.ts';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface OutboundInit {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  timeoutMs?: number;
}

export interface HttpClient {
  request(url: string, init?: OutboundInit): Promise<Response>;
}

export interface HttpOptions {
  userAgent: string;
  timeoutMs: number;
}

export function createHttpClient(fetchImpl: Fetch, { userAgent, timeoutMs }: HttpOptions): HttpClient {
  return {
    request(url, { method, headers = {}, body, timeoutMs: timeout = timeoutMs } = {}) {
      // Call fetchImpl as a plain function: Workers reject `fetch` invoked as a method of another object.
      return fetchImpl(url, {
        method, body, headers: { 'User-Agent': userAgent, ...headers },
        redirect: 'manual', signal: AbortSignal.timeout(timeout)
      });
    }
  };
}

/** Read a successful response no larger than `maxBytes` as text; throws `HTTP <status>` otherwise. */
export async function expectText(response: Response, maxBytes: number): Promise<string> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.body) throw new Error('Empty response');
  return readBoundedText(response.body, maxBytes);
}

/** Parse a successful JSON response no larger than `maxBytes`. */
export const expectJson = async (response: Response, maxBytes: number): Promise<unknown> =>
  JSON.parse(await expectText(response, maxBytes));
