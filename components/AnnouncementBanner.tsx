"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AnnouncementDTO } from "@/lib/announcements";

/**
 * Wall-tablet reminders (docs/ASSISTANT.md §1): polls due announcements every 30s, shows
 * the oldest as a banner and speaks each one once with an en-GB voice. Tapping the banner
 * acknowledges it. Browsers block speech until a user gesture, so speech starts only after
 * the one-time "Tap to enable announcements" tap, which also takes a screen Wake Lock so
 * the tablet doesn't sleep.
 */

const QUERY_KEY = ["announcements-due"];
const POLL_MS = 30_000;

async function fetchDue(): Promise<AnnouncementDTO[]> {
  const res = await fetch("/api/announcements/due", { cache: "no-store" });
  if (!res.ok) throw new Error("Failed to load announcements");
  return res.json();
}

function pickVoice(): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices();
  return (
    voices.find((v) => v.lang === "en-GB" && v.localService) ??
    voices.find((v) => v.lang.replace("_", "-").startsWith("en-GB")) ??
    null
  );
}

function speak(text: string) {
  if (!("speechSynthesis" in window)) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "en-GB";
  const voice = pickVoice();
  if (voice) utterance.voice = voice;
  utterance.rate = 0.95;
  window.speechSynthesis.speak(utterance);
}

export default function AnnouncementBanner() {
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(false);
  const spoken = useRef(new Set<string>());
  const wakeLock = useRef<WakeLockSentinel | null>(null);

  const { data: announcements = [] } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: fetchDue,
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: true,
  });

  const ack = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/announcements/${id}/ack`, { method: "POST" });
      if (!res.ok && res.status !== 404) throw new Error("Failed to dismiss");
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: QUERY_KEY });
      queryClient.setQueryData<AnnouncementDTO[]>(QUERY_KEY, (old) => old?.filter((a) => a.id !== id));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });

  const requestWakeLock = useCallback(async () => {
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    try {
      wakeLock.current = await navigator.wakeLock.request("screen");
    } catch {
      // Denied (e.g. battery saver) -- announcements still work, the screen may just sleep.
    }
  }, []);

  // A wake lock is released whenever the page is hidden; take it again on return.
  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void requestWakeLock();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      void wakeLock.current?.release().catch(() => {});
    };
  }, [enabled, requestWakeLock]);

  // Voices load asynchronously in Chrome; touching getVoices() early primes the list.
  useEffect(() => {
    if ("speechSynthesis" in window) window.speechSynthesis.getVoices();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    for (const a of announcements) {
      if (spoken.current.has(a.id)) continue;
      spoken.current.add(a.id);
      speak(a.text);
    }
  }, [announcements, enabled]);

  function enable() {
    // Speaking inside the tap handler is what unlocks audio for later, timer-driven speech.
    speak("Announcements are on.");
    void requestWakeLock();
    setEnabled(true);
  }

  function dismiss(id: string) {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    ack.mutate(id);
  }

  const current = announcements[0];

  return (
    <>
      {current && (
        <button
          type="button"
          onClick={() => dismiss(current.id)}
          className="fixed inset-x-6 top-6 z-[60] flex items-start gap-5 rounded-3xl border-2 border-amber-300 bg-amber-400 p-6 text-left text-gray-950 shadow-2xl"
        >
          <span className="text-5xl" aria-hidden>
            🔔
          </span>
          <span className="flex-1">
            <span className="block text-3xl font-semibold leading-snug">{current.text}</span>
            <span className="mt-2 block text-lg text-gray-800">
              Tap to dismiss
              {announcements.length > 1 ? ` · ${announcements.length - 1} more` : ""}
            </span>
          </span>
        </button>
      )}
      {!enabled && (
        <button
          type="button"
          onClick={enable}
          className="fixed bottom-6 right-6 z-[60] rounded-full bg-amber-400 px-6 py-4 text-xl font-semibold text-gray-950 shadow-xl"
        >
          🔊 Tap to enable announcements
        </button>
      )}
    </>
  );
}
