// npx bopbop doctor --browser android: adb, the phone, and Chrome on it.
import { connectAndroid, adb, type AndroidDevice } from './browser.ts';

export async function androidCheck(device: AndroidDevice): Promise<{ lines: string[]; ok: boolean }> {
  // a signal ends the process without its exit handlers, and one of them removes the port forward
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(1));
  try {
    const model = await adb(['shell', 'getprop', 'ro.product.model'], device);
    const browser = await connectAndroid(device);
    const { product } = await browser.conn.send('Browser.getVersion');
    await browser.close();
    return { lines: [`✔ phone: ${model}`, `✔ ${product} answers`], ok: true };
  } catch (e) {
    return { lines: [`✖ ${(e as Error).message}`], ok: false };
  }
}
