import { useEffect, useRef, useState } from "react";
import { api, type TokenDisplayState } from "./api";
import { loadAnnounced, loadDevice, saveAnnounced, saveDevice } from "./storage";
import { selectNewReadyAnnouncements, speakTokenReady } from "./voice";

export function App() {
  const [pairingCode, setPairingCode] = useState("");
  const [error, setError] = useState("");
  const [locationId, setLocationId] = useState(loadDevice()?.locationId ?? "");
  const [display, setDisplay] = useState<TokenDisplayState | null>(null);
  const [ready, setReady] = useState(Boolean(loadDevice()));
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const seenRef = useRef<Set<number>>(new Set());
  const announcedRef = useRef<Set<number>>(loadAnnounced());
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!ready) return;
    void bootstrap();
  }, [ready]);

  useEffect(() => {
    if (!ready || !locationId) return;
    const timer = window.setInterval(() => {
      void loadDisplay(locationId, false);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [ready, locationId, voiceEnabled]);

  useEffect(() => {
    if (!ready || !locationId) return;
    const device = loadDevice();
    if (!device) return;
    let socket: WebSocket | null = null;
    let closed = false;
    const connect = async () => {
      try {
        const issued = await api<{ ticket: string }>("/devices/me/ws-ticket", {
          method: "POST",
          body: JSON.stringify({ purpose: "TOKEN_DISPLAY_WS" }),
        });
        const params = new URLSearchParams({ locationId, ticket: issued.ticket });
        const protocol = window.location.protocol === "https:" ? "wss" : "ws";
        socket = new WebSocket(`${protocol}://${window.location.host}/ws/token-display?${params}`);
      } catch {
        if (!closed) {
          window.setTimeout(() => {
            void connect();
          }, 2000);
        }
        return;
      }
      socket.onmessage = () => {
        void loadDisplay(locationId, false);
      };
      socket.onclose = () => {
        if (!closed) {
          void loadDisplay(locationId, true);
          window.setTimeout(() => {
            void connect();
          }, 2000);
        }
      };
    };
    void connect();
    return () => {
      closed = true;
      socket?.close();
    };
  }, [ready, locationId]);

  async function bootstrap() {
    setError("");
    try {
      const ping = await api<{ locationId: string }>("/devices/me/ping", { method: "POST" });
      const device = loadDevice();
      if (device) saveDevice({ ...device, locationId: ping.locationId });
      setLocationId(ping.locationId);
      await loadDisplay(ping.locationId, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load token display");
    }
  }

  async function loadDisplay(id: string, hydrateOnly: boolean) {
    const next = await api<TokenDisplayState>(`/locations/${id}/token-display`);
    setDisplay(next);
    const result = selectNewReadyAnnouncements({
      voiceEnabled: Boolean(next.voiceAnnouncementEnabled) && voiceEnabled,
      incomingReadyTokenNumbers: next.readyTokens.map((row) => row.tokenNumber),
      previouslySeenReady: seenRef.current,
      announced: announcedRef.current,
      hydrateOnly: hydrateOnly || !hydratedRef.current,
    });
    seenRef.current = result.nextSeen;
    announcedRef.current = result.nextAnnounced;
    saveAnnounced(result.nextAnnounced);
    hydratedRef.current = true;
    for (const tokenNumber of result.announce) {
      speakTokenReady(tokenNumber);
    }
  }

  async function pair() {
    setError("");
    try {
      const redeemed = await api<{ deviceId: string; deviceSigningKey: string }>("/devices/redeem", {
        method: "POST",
        body: JSON.stringify({ pairingCode }),
      });
      saveDevice(redeemed);
      setReady(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Pairing failed");
    }
  }

  if (!ready) {
    return (
      <main className="page">
        <h1>Token display</h1>
        <form
          className="card"
          onSubmit={(event) => {
            event.preventDefault();
            void pair();
          }}
        >
          <label>
            Pairing code
            <input value={pairingCode} onChange={(event) => setPairingCode(event.target.value)} />
          </label>
          <button type="submit">Pair TOKEN_DISPLAY</button>
          {error ? <p className="error">{error}</p> : null}
        </form>
      </main>
    );
  }

  return (
    <main className="page">
      <header className="bar">
        <h1>NOW READY</h1>
        <label className={display?.voiceAnnouncementEnabled ? undefined : "voice-disabled"}>
          <input
            type="checkbox"
            disabled={!display?.voiceAnnouncementEnabled}
            checked={Boolean(display?.voiceAnnouncementEnabled) && voiceEnabled}
            onChange={(event) => setVoiceEnabled(event.target.checked)}
          />
          {display?.voiceAnnouncementEnabled ? "Voice" : "Voice disabled by location"}
        </label>
      </header>
      {error ? <p className="error">{error}</p> : null}
      <section className="ready">
        {(display?.readyTokens ?? []).map((row) => (
          <p key={row.orderId} className="token">
            {row.tokenNumber}
          </p>
        ))}
      </section>
      <h2>PREPARING</h2>
      <section className="preparing">
        {(display?.preparingTokens ?? []).map((row) => (
          <p key={row.orderId} className="token-small">
            {row.tokenNumber}
          </p>
        ))}
      </section>
    </main>
  );
}
