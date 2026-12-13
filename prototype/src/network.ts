import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { packageVersion } from './version.ts';

// Network formatting: cookie redaction, sizes, durations and DevTools-style timing phases.
// Cookie and credential header values are often login sessions or keys: shown as a prefix + length (length only up to 6 characters) unless BBM_SHOW_COOKIES=1 (a server
// setting on purpose, so a page cannot talk the model into revealing them). Applies to the details view and HAR files.
export const showCookies = () => process.env.BBM_SHOW_COOKIES === '1';
export const redact = (v: string) => {
  if (showCookies() || v.length === 0) return v;
  // A four-character prefix can show most or all of a short value.
  const prefix = v.length <= 6 ? '' : v.slice(0, 4);
  return `${prefix}…(${v.length} chars)`;
};
// Headers that carry credentials (tokens, keys) are shortened like cookie values.
const CREDENTIAL_HEADER =
  /^(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$|token|secret|api[-_]?key|password/i;
const redactHeader = (name: string, value: string) => {
  const n = name.toLowerCase();
  if (CREDENTIAL_HEADER.test(n))
    return String(value)
      .split('\n')
      .map((v) => redact(v))
      .join('\n');
  if (n === 'cookie')
    return String(value)
      .split(/;\s*/)
      .map((kv) => {
        const i = kv.indexOf('=');
        return i < 0 ? kv : `${kv.slice(0, i)}=${redact(kv.slice(i + 1))}`;
      })
      .join('; ');
  if (n === 'set-cookie')
    return String(value)
      .split('\n')
      .map((line) => line.replace(/^([^=;]+)=([^;]*)/, (_, k: string, v: string) => `${k}=${redact(v)}`))
      .join('\n');
  return value;
};
export const kb = (n: number | null | undefined) => (n == null ? '' : n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}kB`);
const durMs = (e: { ts: number; end?: number | null }) => (e.end != null ? Math.round((e.end - e.ts) * 1000) : null);
/** DevTools-style phases from response.timing (ms). */
function phases(t: Record<string, number> | null | undefined) {
  if (!t) return null;
  const d = (a: string, b: string) => (t[a] >= 0 && t[b] >= 0 ? Math.round(t[b] - t[a]) : 0);
  return {
    dns: d('dnsStart', 'dnsEnd'),
    connect: d('connectStart', 'connectEnd'),
    tls: d('sslStart', 'sslEnd'),
    send: d('sendStart', 'sendEnd'),
    wait: d('sendEnd', 'receiveHeadersEnd'),
  };
}

export interface NetworkEntry {
  id: string;
  method: string;
  url: string;
  type?: string;
  ts: number;
  wall?: number;
  postData?: string;
  status: number | null;
  statusText?: string;
  mime?: string;
  timing?: Record<string, number>;
  protocol?: string;
  remote?: string;
  reqHeaders?: Record<string, string>;
  resHeaders?: Record<string, string>;
  size?: number;
  end?: number;
  failed?: string;
  started?: number;
  body?: { body: string; base64Encoded: boolean }; // kept when the debugger was released while idle
}

export type NetworkBody = { body: string; base64Encoded: boolean };

export interface NetworkOptions {
  tab?: string;
  cookies?: boolean;
  har?: string;
  id?: string;
  maxChars?: number;
  all?: boolean;
  type?: string;
  pattern?: string;
  failed?: boolean;
  method?: string;
  status?: string | number;
  limit?: number;
}

export async function formatNetwork<E extends NetworkEntry>(
  entries: Map<string, E>,
  opts: NetworkOptions,
  getBody: (entry: E) => Promise<NetworkBody | string>,
  gapNote = '',
) {
  if (opts.id) {
    const e = entries.get(opts.id);
    if (!e) return `no request ${opts.id}`;
    let body = '';
    try {
      const r = e.body ?? (await getBody(e));
      body = typeof r === 'string' ? r : r.base64Encoded ? `(binary ${r.body.length} b64 chars)` : r.body.slice(0, opts.maxChars || 4000);
    } catch (err: any) {
      body = `(body unavailable: ${err.message})`;
    }
    const ph = phases(e.timing);
    const hdrs = (h: Record<string, string> | undefined) =>
      Object.entries(h || {})
        .map(([k, v]) => `  ${k}: ${redactHeader(k, v)}`)
        .join('\n');
    return [
      `${e.method} ${e.url}`,
      `status ${e.status ?? e.failed ?? '…'} ${e.statusText || ''} ${e.mime || ''} ${e.protocol || ''}`.trim(),
      `time ${durMs(e) ?? '…'}ms, size ${kb(e.size) || '?'}${ph ? `\ntiming: dns ${ph.dns}ms, connect ${ph.connect}ms, tls ${ph.tls}ms, send ${ph.send}ms, wait ${ph.wait}ms` : ''}`,
      `request headers:\n${hdrs(e.reqHeaders)}`,
      e.postData ? `request body: ${e.postData}` : null,
      `response headers:\n${hdrs(e.resHeaders)}`,
      `response body:\n${body}`,
    ]
      .filter(Boolean)
      .join('\n');
  }
  let list = [...entries.values()];
  if (!opts.all && !opts.type) list = list.filter((e) => !['Image', 'Font', 'Stylesheet', 'Media'].includes(e.type ?? ''));
  if (opts.pattern) {
    const re = new RegExp(opts.pattern, 'i');
    list = list.filter((e) => re.test(e.url));
  }
  if (opts.failed) list = list.filter((e) => e.failed || (e.status && e.status >= 400));
  if (opts.method) {
    const m = opts.method.toUpperCase();
    list = list.filter((e) => e.method === m);
  }
  if (opts.status) list = list.filter((e) => String(e.status ?? '').startsWith(String(opts.status).replace(/x+$/i, '')));
  if (opts.type) {
    const t = opts.type.toLowerCase();
    list = list.filter((e) => (e.type || '').toLowerCase() === t);
  }
  return (
    (list
      .slice(-(opts.limit || 40))
      .map((e) => {
        const ms = durMs(e);
        return `${e.id} ${e.method} ${e.status ?? (e.failed || '…')} ${e.type || ''} ${ms != null ? ms + 'ms' : '…'} ${kb(e.size)} ${e.url.slice(0, 150)}`.replace(
          / +/g,
          ' ',
        );
      })
      .join('\n') || '(no requests)') + gapNote
  );
}

/** Files the agent saves (HAR) go into one folder, by name only: a model cannot pick a path. */
function outputPath(name: string | undefined, ext: string) {
  const dir = process.env.BBM_OUTPUT_DIR || join(homedir(), 'Downloads', 'bbm');
  mkdirSync(dir, { recursive: true });
  let base =
    basename(String(name || 'capture'))
      .replace(/[^\w.-]+/g, '_')
      .replace(/^\.+/, '') || 'capture';
  if (!base.endsWith(ext)) base += ext;
  return join(dir, base);
}

export function saveHar(network: Map<string, NetworkEntry>, file: string) {
  const entries = [...network.values()]
    .filter((e) => e.status != null || e.failed)
    .map((e) => {
      const ph: Partial<NonNullable<ReturnType<typeof phases>>> = phases(e.timing) || {};
      const hdr = (h: Record<string, string> | undefined) =>
        Object.entries(h || {}).map(([name, value]) => ({ name, value: String(redactHeader(name, value)) }));
      const time = durMs(e) ?? 0;
      const receive = Math.max(0, time - (ph.dns || 0) - (ph.connect || 0) - (ph.send || 0) - (ph.wait || 0));
      return {
        startedDateTime: new Date((e.wall || Date.now() / 1000) * 1000).toISOString(),
        time,
        request: {
          method: e.method,
          url: e.url,
          httpVersion: e.protocol || 'HTTP/1.1',
          headers: hdr(e.reqHeaders),
          queryString: [],
          cookies: [],
          headersSize: -1,
          bodySize: e.postData ? e.postData.length : 0,
          ...(e.postData ? { postData: { mimeType: '', text: e.postData } } : {}),
        },
        response: {
          status: e.status || 0,
          statusText: e.statusText || e.failed || '',
          httpVersion: e.protocol || 'HTTP/1.1',
          headers: hdr(e.resHeaders),
          cookies: [],
          content: { size: e.size || 0, mimeType: e.mime || '' },
          redirectURL: '',
          headersSize: -1,
          bodySize: e.size ?? -1,
        },
        cache: {},
        timings: { blocked: -1, dns: ph.dns ?? -1, connect: ph.connect ?? -1, ssl: ph.tls ?? -1, send: ph.send ?? 0, wait: ph.wait ?? 0, receive },
      };
    });
  const out = outputPath(file, '.har');
  writeFileSync(out, JSON.stringify({ log: { version: '1.2', creator: { name: 'bopbop', version: packageVersion() }, entries } }, null, 1));
  return `saved ${entries.length} requests to ${out}`;
}
