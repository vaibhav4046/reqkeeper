/**
 * Is Request's gateway answering? Asked one time, before the end-to-end run starts anything.
 *
 * Without this, a gateway that is down shows as five failed checks about the server, each after a
 * slow read, and none of them names the cause. The answer is never a pass: it says why, or it
 * hands back the body that was read.
 */

export type GatewayProbe = { ok: true; body: unknown } | { ok: false; why: string };

export async function probeGateway(gateway: string, channelId: string, timeoutMs = 30_000): Promise<GatewayProbe> {
  const url = `${gateway.replace(/\/+$/, "")}/getTransactionsByChannelId?channelId=${encodeURIComponent(channelId)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, why: `answered HTTP ${res.status}` };
    }
    const text = await res.text();
    try {
      return { ok: true, body: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, why: `answered HTTP ${res.status} with a body that is not JSON` };
    }
  } catch (e) {
    const error = e as Error & { cause?: { code?: string; message?: string } };
    if (error.name === "TimeoutError") return { ok: false, why: `did not answer in ${timeoutMs} ms` };
    return { ok: false, why: `could not be reached (${error.cause?.code ?? error.cause?.message ?? error.message})` };
  }
}
