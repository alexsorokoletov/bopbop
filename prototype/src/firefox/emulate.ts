// emulate over WebDriver BiDi: viewport, user agent, locale, timezone, geolocation, offline.
// Firefox has no BiDi command for touch, media features, throttling or CPU slowdown: those go on one "not available" line.
import { DEVICES, NETWORKS } from '../emulation.ts';
import type { FirefoxBidi } from './bidi.ts';

export interface FirefoxEmulateOptions {
  reset?: boolean;
  device?: string;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
  window?: boolean;
  userAgent?: string;
  locale?: string;
  timezone?: string;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  colorScheme?: string;
  reducedMotion?: string;
  network?: string;
  cpu?: number;
}

/** Per-tab emulation state: the size to start from, and the origins that got a geolocation permission. */
export interface FirefoxEmulation {
  size?: { width: number; height: number; dpr: number };
  geoOrigins: Set<string>;
}

const unknownCommand = (error: unknown) => /^unknown command\b/i.test(String((error as Error).message));

export async function emulateBidi(
  bidi: FirefoxBidi,
  context: string,
  state: FirefoxEmulation,
  opts: FirefoxEmulateOptions,
  origin: () => Promise<string>,
  /** False in the user's own Firefox (attach mode): never change its stored site permissions. */
  grantPermission = true,
): Promise<string> {
  const contexts = [context];
  if (opts.reset) {
    const failed: string[] = [];
    // A command this Firefox version lacks has nothing to reset; any other failure is reported.
    const clear = (method: string, send: () => Promise<unknown>) =>
      send().then(
        () => true,
        (error: unknown) => {
          if (unknownCommand(error)) return true;
          failed.push(`${method}: ${(error as Error).message}`);
          return false;
        },
      );
    await Promise.all([
      clear('browsingContext.setViewport', () => bidi.send('browsingContext.setViewport', { context, viewport: null, devicePixelRatio: null })),
      clear('emulation.setUserAgentOverride', () => bidi.send('emulation.setUserAgentOverride', { userAgent: null, contexts })),
      clear('emulation.setLocaleOverride', () => bidi.send('emulation.setLocaleOverride', { locale: null, contexts })),
      clear('emulation.setTimezoneOverride', () => bidi.send('emulation.setTimezoneOverride', { timezone: null, contexts })),
      clear('emulation.setGeolocationOverride', () => bidi.send('emulation.setGeolocationOverride', { coordinates: null, contexts })),
      clear('emulation.setNetworkConditions', () => bidi.send('emulation.setNetworkConditions', { networkConditions: null, contexts })),
      // Forget an origin only once its permission is back to prompt, so a failed reset can be retried.
      ...[...state.geoOrigins].map(async (o) => {
        const done = await clear('permissions.setPermission', () =>
          bidi.send('permissions.setPermission', { descriptor: { name: 'geolocation' }, state: 'prompt', origin: o }),
        );
        if (done) state.geoOrigins.delete(o);
      }),
    ]);
    if (failed.length) throw new Error(`emulation reset failed: ${failed.join('; ')}`);
    state.size = undefined;
    return 'emulation reset';
  }

  const dev = opts.device ? DEVICES[opts.device] : null;
  if (opts.device && !dev) throw new Error(`unknown device ${opts.device}; one of ${Object.keys(DEVICES).join(', ')}`);
  if (opts.network && !NETWORKS[opts.network]) throw new Error(`unknown network ${opts.network}; one of ${Object.keys(NETWORKS).join(', ')}`);
  const resize = !!(dev || opts.width || opts.height);
  const viewport = resize && !opts.window; // window=true has no BiDi command

  // Options with no BiDi command. They are checked before any change, so an all-unsupported call changes nothing.
  const unavailable: string[] = [];
  if (resize && opts.window) unavailable.push('window (use the viewport size instead)');
  if (viewport && (opts.mobile ?? dev?.mobile)) unavailable.push('touch (mobile)');
  if (opts.colorScheme) unavailable.push('colorScheme');
  if (opts.reducedMotion) unavailable.push('reducedMotion');
  if (opts.network && !['offline', 'none'].includes(opts.network)) unavailable.push(`network ${opts.network} (only offline and none)`);
  if (opts.cpu) unavailable.push('cpu');

  const out: string[] = [];
  // A command that this Firefox version does not have is also "not available", not a failure.
  const run = async (label: string, method: string, fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      out.push(done);
    } catch (error) {
      if (!unknownCommand(error)) throw error;
      unavailable.push(`${label} (this Firefox version has no ${method})`);
    }
  };

  if (viewport) {
    const cur = state.size;
    const size = {
      width: opts.width || dev?.width || cur?.width || 1280,
      height: opts.height || dev?.height || cur?.height || 800,
      dpr: opts.deviceScaleFactor || dev?.deviceScaleFactor || cur?.dpr || 1,
    };
    await bidi.send('browsingContext.setViewport', { context, viewport: { width: size.width, height: size.height }, devicePixelRatio: size.dpr });
    state.size = size;
    out.push(`viewport ${size.width}×${size.height} @${size.dpr}x`);
  }
  const userAgent = opts.userAgent || (viewport ? dev?.ua : undefined);
  if (userAgent)
    await run(
      'userAgent',
      'emulation.setUserAgentOverride',
      () => bidi.send('emulation.setUserAgentOverride', { userAgent, contexts }),
      `user agent ${opts.userAgent ? 'custom' : opts.device}`,
    );
  const locale = opts.locale;
  if (locale) await run('locale', 'emulation.setLocaleOverride', () => bidi.send('emulation.setLocaleOverride', { locale, contexts }), `locale ${locale}`);
  const timezone = opts.timezone;
  if (timezone)
    await run('timezone', 'emulation.setTimezoneOverride', () => bidi.send('emulation.setTimezoneOverride', { timezone, contexts }), `timezone ${timezone}`);
  const geo = opts.geolocation;
  if (geo) {
    // The position first: a grant without an override would let the site read the real location.
    const coordinates = { latitude: geo.latitude, longitude: geo.longitude, accuracy: geo.accuracy ?? 1 };
    let overridden = false;
    await run(
      'geolocation',
      'emulation.setGeolocationOverride',
      async () => {
        await bidi.send('emulation.setGeolocationOverride', { coordinates, contexts });
        overridden = true;
      },
      `geolocation ${geo.latitude},${geo.longitude}`,
    );
    // The page asks before it reads the position: grant it for the page's origin (http/https pages only).
    const grant = async () => {
      if (!grantPermission) return "no permission granted in your own Firefox: allow the page's location prompt";
      const o = await origin().catch(() => 'null');
      if (o === 'null' || !/^https?:/.test(o)) return 'no permission granted: the page has no origin; navigate to an http(s) page first';
      await bidi.send('permissions.setPermission', { descriptor: { name: 'geolocation' }, state: 'granted', origin: o });
      state.geoOrigins.add(o);
      return `permission granted for ${o}`;
    };
    if (overridden) out[out.length - 1] += ` (${await grant()})`;
  }
  if (opts.network === 'offline' || opts.network === 'none') {
    const networkConditions = opts.network === 'offline' ? ({ type: 'offline' } as const) : null;
    await run(
      'network',
      'emulation.setNetworkConditions',
      () => bidi.send('emulation.setNetworkConditions', { networkConditions, contexts }),
      `network ${opts.network}`,
    );
  }

  const missing = unavailable.length ? `not available in Firefox: ${unavailable.join(', ')}` : '';
  if (!out.length && missing) throw new Error(missing);
  if (!out.length) return 'nothing to change (give device, width/height, userAgent, locale, timezone, geolocation, network offline/none or reset)';
  return out.join('; ') + (missing ? `\n${missing}` : '');
}
