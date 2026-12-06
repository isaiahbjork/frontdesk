import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadDay, serverToken } from "./data.ts";
import { dayBounds, inboxAt } from "./state.ts";
import type { ConsoleData, LocalDecision } from "./types.ts";
import { dayLabel, hhmm, Mark, setZone } from "./ui.tsx";
import { Evals } from "./views/Evals.tsx";
import { Inbox } from "./views/Inbox.tsx";

type Route = { tab: "inbox" | "evals"; conv: string | null };
const FAR = "9999-12-31T00:00:00.000Z";

function readRoute(): Route {
  const [tab, conv] = location.hash.replace(/^#\/?/, "").split("/");
  return {
    tab: tab === "evals" ? "evals" : "inbox",
    conv: conv && !conv.startsWith("token=") ? decodeURIComponent(conv) : null,
  };
}

export function App() {
  const [token] = useState(serverToken);
  const [data, setData] = useState<ConsoleData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [route, setRoute] = useState(readRoute);
  const [local, setLocal] = useState<Record<string, LocalDecision>>({});
  const [clock, setClock] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);

  const refresh = useCallback(() => {
    loadDay()
      .then((d) => (setZone(d.business.time_zone), setData(d)))
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(refresh, [refresh]);

  const live = !!data?.live && !!token;
  // A live inbox refreshes itself, so messages from the webhook show up without a reload.
  useEffect(() => {
    if (!live) return;
    const id = setInterval(refresh, 4000);
    return () => clearInterval(id);
  }, [live, refresh]);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const bounds = useMemo(() => (data ? dayBounds(data) : null), [data]);
  const end = bounds ? Date.parse(bounds.end) : 0;
  const now = live ? end : (clock ?? end);
  const atEnd = live || now >= end;
  const t = live ? FAR : new Date(now).toISOString();

  // Playback: about 25 minutes of the day per second.
  const raf = useRef<number | null>(null);
  useEffect(() => {
    if (!playing || !bounds) return;
    let last = performance.now();
    const tick = (ts: number) => {
      const dt = ts - last;
      last = ts;
      setClock((c) => {
        const next = (c ?? Date.parse(bounds.start)) + dt * 25_000;
        if (next >= end) {
          setPlaying(false);
          return end;
        }
        return next;
      });
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    };
  }, [playing, bounds, end]);

  const views = useMemo(() => (data ? inboxAt(data, t, local, atEnd) : []), [data, t, local, atEnd]);
  const waiting = views.filter((v) => v.waiting).length;
  const selected = route.conv ?? views.find((v) => v.waiting)?.conv.id ?? views[0]?.conv.id ?? null;

  if (error) return <main className="fatal">Could not load the inbox: {error}</main>;
  if (!data || !bounds) return <main className="fatal" aria-busy="true" />;

  const go = (r: Partial<Route>) => {
    const next = { ...route, ...r };
    location.hash =
      next.tab === "evals" ? "/evals" : `/inbox${next.conv ? `/${encodeURIComponent(next.conv)}` : ""}`;
  };
  const ticks = data.messages.filter((m) => m.direction === "in").map((m) => Date.parse(m.at));
  const span = end - Date.parse(bounds.start);

  return (
    <div className="shell">
      <header className="top">
        <a className="brand" href="#/inbox" aria-label="frontdesk">
          <Mark />
          <span className="word">frontdesk</span>
          <span className="slash">/</span>
          <span className="agent">{data.business.name}</span>
        </a>
        <p className={`source ${data.source}`} title={data.label}>
          <span className="dot" aria-hidden />
          {data.label}
        </p>
      </header>

      <nav className="tabs" aria-label="Views">
        <button
          className={route.tab === "inbox" ? "on" : ""}
          aria-current={route.tab === "inbox" ? "page" : undefined}
          onClick={() => go({ tab: "inbox" })}
        >
          Inbox{waiting > 0 && <span className="count">{waiting}</span>}
        </button>
        <button
          className={route.tab === "evals" ? "on" : ""}
          aria-current={route.tab === "evals" ? "page" : undefined}
          onClick={() => go({ tab: "evals" })}
        >
          Evals
        </button>
      </nav>

      {route.tab === "inbox" && !live && (
        <div className="clock">
          <button
            className="play"
            onClick={() => (now >= end && setClock(Date.parse(bounds.start)), setPlaying(!playing))}
            aria-label={playing ? "Pause" : "Replay the day"}
          >
            {playing ? (
              <svg viewBox="0 0 16 16" aria-hidden>
                <rect x="3.5" y="3" width="3" height="10" rx="1" />
                <rect x="9.5" y="3" width="3" height="10" rx="1" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" aria-hidden>
                <path d="M5 3.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L5.9 2.7a.6.6 0 0 0-.9.5Z" />
              </svg>
            )}
          </button>
          <div className="when">
            <span className="d">{dayLabel(bounds.end)}</span>
            <span className="h">{hhmm(new Date(now).toISOString())}</span>
          </div>
          <div className="track">
            <div className="ticks" aria-hidden>
              {ticks.map((x, i) => (
                <span
                  key={i}
                  className={x <= now ? "past" : ""}
                  style={{ left: `${((x - Date.parse(bounds.start)) / span) * 100}%` }}
                />
              ))}
            </div>
            <input
              type="range"
              min={Date.parse(bounds.start)}
              max={end}
              step={60_000}
              value={now}
              onChange={(e) => (setPlaying(false), setClock(Number(e.target.value)))}
              aria-label="Time of day"
              aria-valuetext={hhmm(new Date(now).toISOString())}
            />
          </div>
          <button className="link small" disabled={atEnd} onClick={() => (setPlaying(false), setClock(end))}>
            End of day
          </button>
        </div>
      )}

      <main className="view">
        {route.tab === "inbox" ? (
          <Inbox
            data={data}
            t={t}
            atEnd={atEnd}
            live={live}
            local={local}
            onLocal={(id, d) => setLocal((m) => ({ ...m, [id]: d }))}
            onChanged={refresh}
            selected={selected}
            onSelect={(conv) => go({ conv })}
          />
        ) : (
          <Evals />
        )}
      </main>

      <footer className="foot">
        <p>
          Sample data: one Saturday in July at {data.business.name}, six holiday rentals in{" "}
          {data.business.town}, Maine. Guests write on WhatsApp and through Airbnb, Booking.com and Vrbo.
          Phone numbers are in the reserved 555-01xx range and the domain is <code>.example</code>.
          {data.source === "test-model" &&
            " This copy was produced by the test model, a deterministic rules-based stand-in for Claude, so tokens and cost read zero."}
          {data.source === "recorded" &&
            " This copy replays a day recorded with Claude (claude-sonnet-5-5). Its drafts were decided by operator.yaml, the sample's stand-in for the team; the last ones of the evening wait for you."}
        </p>
        <p>
          <a href="https://github.com/isaiahbjork/frontdesk">github.com/isaiahbjork/frontdesk</a> · Built by{" "}
          <a href="https://isaiahbjork.com">Isaiah Bjorklund</a>
        </p>
      </footer>
    </div>
  );
}
