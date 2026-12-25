// npx bopbop doctor --browser android: adb, the phone, and Chrome on it.
import { connectAndroid, adb, type AndroidDevice } from './browser.ts';

export async function androidCheck(device: AndroidDevice): Promise<{ lines: string[]; ok: boolean }> {
  // a signal ends the process without its exit handlers, and one of them removes the port forward
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(1));
  try {
    const model = await adb(['shell', 'getprop', 'ro.product.model'], device);
    const browser = await connectAndroid(device);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Chrome on the phone stopped answering: unlock the phone and try again')), 5000);
    });
    try {
      const { product } = await Promise.race([browser.conn.send('Browser.getVersion'), late]);
      return { lines: [`✔ phone: ${model}`, `✔ ${product} answers`], ok: true };
    } finally {
      clearTimeout(timer);
      await browser.close();
    }
  } catch (e) {
    return { lines: [`✖ ${(e as Error).message}`], ok: false };
  }
}
