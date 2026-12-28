import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

interface Reading {
  batteryId: string;
  takenAt: string;
  socPercent: number;
  powerKw: number;
  temperatureC: number;
}

interface Command {
  commandId: string;
  batteryId: string;
  action: string;
  powerKw: number;
  state: string;
  updatedAt: string;
}

const MEANING: Record<string, string> = {
  RESERVED: "Not sent yet",
  SENDING: "Sent, waiting for the reply",
  SUCCEEDED: "Ran once",
  REFUSED: "The battery refused it",
  UNKNOWN: "No reply. It is not sent again",
  NOT_EXECUTED: "Proved that it did not run",
  CONFLICT: "Evidence disagrees. A person must look",
};

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return (await res.json()) as T;
}

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB");
// A UUID is cut to its first group. An id that a person typed stays whole.
const short = (id: string) => (id.length > 24 ? id.slice(0, 8) : id);

/** Power, not charge: a command shows at once. Above the middle line charges, below it discharges. */
function Trace({ readings }: { readings: Reading[] }) {
  const values = readings.map((r) => r.powerKw);
  const top = Math.max(5, ...readings.map((r) => Math.abs(r.powerKw)));
  const points = [...readings].reverse().map((r, i, all) => `${(i / Math.max(1, all.length - 1)) * 300},${30 - (r.powerKw / top) * 28}`);
  return (
    <figure>
      <figcaption>
        Power over the last {readings.length} readings, oldest on the left. Above the middle line the battery charges, below it
        discharges. Lowest {Math.min(...values).toFixed(2)} kW, highest {Math.max(...values).toFixed(2)} kW.
      </figcaption>
      <svg viewBox="0 0 300 60" preserveAspectRatio="none" aria-hidden="true">
        <line x1="0" y1="30" x2="300" y2="30" />
        <polyline points={points.join(" ")} />
      </svg>
    </figure>
  );
}

function App() {
  const [readings, setReadings] = useState<Reading[]>([]);
  const [commands, setCommands] = useState<Command[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [action, setAction] = useState("CHARGE");
  const [power, setPower] = useState(5);
  const [last, setLast] = useState<object>();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needsToken, setNeedsToken] = useState(false);
  // Kept for this tab only.
  const [token, setToken] = useState(() => sessionStorage.getItem("rk-token") ?? "");

  useEffect(() => {
    let timer: number;
    let stopped = false;
    const poll = async () => {
      try {
        const [r, c] = await Promise.all([get<Reading[]>("/api/readings"), get<Command[]>("/api/commands")]);
        setReadings(r);
        setCommands(c);
        setError("");
      } catch (e) {
        setError(`Cannot read the service: ${(e as Error).message}`);
      }
      setLoaded(true);
      // A request can be in flight when the effect is cleaned up. It must not start a second loop.
      if (!stopped) timer = window.setTimeout(poll, 2000);
    };
    void poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);

  async function send(body: object) {
    setLast(body);
    setBusy(true);
    setResult("");
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch("/api/commands", { method: "POST", headers, body: JSON.stringify(body) });
      // Both of these refuse before anything happens, so the same command is safe to send again.
      if (res.status === 401) {
        setNeedsToken(true);
        setResult("Not sent: the service needs a token. Enter it, then send the same command again.");
        return;
      }
      if (res.status === 429) {
        setResult("Not sent: too many commands at once. Wait a second, then send the same command again.");
        return;
      }
      if (!res.ok) throw new Error(`the service answered ${res.status}`);
      const command = (await res.json()) as Command;
      setResult(`Command ${short(command.commandId)}: ${MEANING[command.state] ?? command.state}.`);
    } catch (e) {
      // The outcome is not known here. "Send the same command again" is safe for that reason.
      setResult(`No answer: ${(e as Error).message}. Send the same command again to find out.`);
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void send({ commandId: crypto.randomUUID(), batteryId: "sim-battery-1", action, powerKw: action === "IDLE" ? 0 : power });
  }

  const now = readings[0];
  // "None" and "not known" are different answers. With the service down, only the second is true.
  const nothing = (what: string, empty: string) => (!loaded ? `Loading ${what}…` : error ? `The ${what} are not available. The page tries again every 2 seconds.` : empty);
  return (
    <main>
      <header>
        <h1>Battery dashboard</h1>
        <p className="simulated">SIMULATED data. There is no real battery.</p>
      </header>
      {error && <p role="alert" className="error">{error}. {readings.length + commands.length > 0 && "The values below are the last ones received."}</p>}

      <section aria-labelledby="now">
        <h2 id="now">Latest reading</h2>
        {now ? (
          <dl>
            <div><dt>Charge</dt><dd>{now.socPercent.toFixed(2)} %</dd></div>
            <div><dt>Power</dt><dd>{now.powerKw.toFixed(2)} kW</dd></div>
            <div><dt>Temperature</dt><dd>{now.temperatureC.toFixed(1)} °C</dd></div>
            <div><dt>Taken at</dt><dd>{time(now.takenAt)}</dd></div>
          </dl>
        ) : (
          <p>{nothing("readings", "No readings yet. Start the simulated battery.")}</p>
        )}
        {readings.length > 1 && <Trace readings={readings} />}
      </section>

      <section aria-labelledby="send">
        <h2 id="send">Send a command</h2>
        <form onSubmit={submit}>
          <label>
            Action
            <select value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="CHARGE">Charge</option>
              <option value="DISCHARGE">Discharge</option>
              <option value="IDLE">Idle</option>
            </select>
          </label>
          <label>
            Power (kW)
            <input type="number" min="0" max="100" step="0.5" required value={power} onChange={(e) => setPower(Number(e.target.value))} />
          </label>
          {needsToken && (
            <label>
              Access token
              <input
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                  sessionStorage.setItem("rk-token", e.target.value);
                }}
              />
            </label>
          )}
          <button type="submit" disabled={busy}>{busy ? "Sending…" : "Send command"}</button>
          <button type="button" className="quiet" disabled={!last || busy} onClick={() => last && void send(last)}>
            Send the same command again
          </button>
        </form>
        <p role="status">{result}</p>
      </section>

      <section aria-labelledby="status">
        <h2 id="status">Command status</h2>
        <div className="scroll" tabIndex={0} role="region" aria-label="Commands table">
          <table>
            <thead>
              <tr><th scope="col">Command</th><th scope="col">Action</th><th scope="col">kW</th><th scope="col">State</th><th scope="col">Updated</th></tr>
            </thead>
            <tbody>
              {commands.map((c) => (
                <tr key={c.commandId}>
                  <td><code>{short(c.commandId)}</code></td>
                  <td>{c.action}</td>
                  <td>{c.powerKw.toFixed(2)}</td>
                  <td><strong className={`state ${c.state}`}>{c.state.replace("_", " ")}</strong> {MEANING[c.state]}</td>
                  <td>{time(c.updatedAt)}</td>
                </tr>
              ))}
              {commands.length === 0 && <tr><td colSpan={5}>{nothing("commands", "No commands yet. Send one with the form above.")}</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
