// Translate BiDi events into the same records used by Chrome's network views.
import type { NetworkEntry, NetworkBody } from '../network.ts';
import type { BidiBytes, BidiHeaders, BidiNetworkEvent, BidiEvents } from './bidi.ts';

export interface FirefoxNetworkEntry extends NetworkEntry {
  redirectCount: number;
}

export const unsupportedCollector = (error: unknown) => /^(unknown command|invalid argument):/i.test(String((error as Error).message));
const decode = (bytes: BidiBytes) => (bytes.type === 'base64' ? Buffer.from(bytes.value, 'base64').toString('utf8') : bytes.value);
const headers = (values: BidiHeaders) => {
  const result: Record<string, string> = {};
  for (const { name, value } of values) result[name] = result[name] === undefined ? decode(value) : `${result[name]}\n${decode(value)}`;
  return result;
};

// BiDi request destination / initiator type -> Chrome's resource type names (the network tool's type= filter)
const DESTINATION_TYPES: Record<string, string> = {
  document: 'Document',
  iframe: 'Document',
  frame: 'Document',
  script: 'Script',
  worker: 'Script',
  sharedworker: 'Script',
  image: 'Image',
  font: 'Font',
  style: 'Stylesheet',
  audio: 'Media',
  video: 'Media',
  track: 'Media',
};
const INITIATOR_TYPES: Record<string, string> = { fetch: 'Fetch', xmlhttprequest: 'XHR', beacon: 'Ping', eventsource: 'EventSource', websocket: 'WebSocket' };

function resourceType(request: BidiNetworkEvent['request']) {
  if (request.destination && DESTINATION_TYPES[request.destination]) return DESTINATION_TYPES[request.destination];
  return INITIATOR_TYPES[request.initiatorType || ''] || 'Other';
}

export function bufferNetwork(
  buffer: Map<string, FirefoxNetworkEntry>,
  method: 'network.beforeRequestSent' | 'network.responseCompleted' | 'network.fetchError',
  event: BidiEvents[typeof method],
  onEvict?: (id: string) => void,
) {
  const { request, timestamp, redirectCount } = event;
  if (method === 'network.beforeRequestSent') {
    const type = resourceType(request);
    if (['WebSocket', 'EventSource'].includes(type) || /^(moz-extension:|blob:)/.test(request.url)) return;
    buffer.set(request.request, {
      id: request.request,
      method: request.method,
      url: request.url,
      type,
      ts: timestamp / 1000,
      wall: timestamp / 1000,
      status: null,
      reqHeaders: headers(request.headers),
      redirectCount,
    });
    if (buffer.size > 300) {
      const oldest = buffer.keys().next().value!;
      buffer.delete(oldest);
      onEvict?.(oldest); // release the browser-side record too
    }
    return;
  }
  const entry = buffer.get(request.request);
  if (!entry || entry.redirectCount !== redirectCount) return;
  entry.end = timestamp / 1000;
  if ('errorText' in event) entry.failed = event.errorText;
  if ('response' in event) {
    const response = event.response;
    Object.assign(entry, {
      status: response.status,
      statusText: response.statusText,
      mime: response.mimeType,
      protocol: response.protocol,
      resHeaders: headers(response.headers),
      size: response.bytesReceived,
    });
    const t = request.timings;
    if (t)
      entry.timing = {
        dnsStart: t.dnsStart,
        dnsEnd: t.dnsEnd,
        connectStart: t.connectStart,
        connectEnd: t.connectEnd,
        sslStart: t.tlsStart > 0 ? t.tlsStart : -1,
        sslEnd: t.tlsStart > 0 ? t.connectEnd : -1,
        // BiDi has no upload-end timestamp. Keep send at zero and measure wait from requestStart.
        sendStart: t.requestStart,
        sendEnd: t.requestStart,
        receiveHeadersEnd: t.responseStart,
      };
  }
}

export function responseBody(bytes: BidiBytes, mime = ''): NetworkBody {
  // BiDi's base64 is a wire encoding, including for text. Chrome exposes text decoded.
  const text = /^(text\/|application\/(.*\+)?(json|xml)|application\/(javascript|x-javascript|x-www-form-urlencoded)|image\/svg\+xml)/i.test(mime);
  return bytes.type === 'string' || text ? { body: decode(bytes), base64Encoded: false } : { body: bytes.value, base64Encoded: true };
}
