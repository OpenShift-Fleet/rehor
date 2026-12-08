import { setTimeout as sleep } from "node:timers/promises";

const [pid, seconds, ...urls] = process.argv.slice(2);
const deadline = Date.now() + Number(seconds) * 1000;
let pending = urls;
while (pending.length) {
  process.kill(Number(pid), 0);
  const ready = await Promise.all(
    pending.map(async (url) => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    }),
  );
  pending = pending.filter((_url, index) => !ready[index]);
  if (pending.length === 0) break;
  if (Date.now() >= deadline) throw new Error(`Server readiness timed out: ${pending.join(", ")}`);
  await sleep(1000);
}
