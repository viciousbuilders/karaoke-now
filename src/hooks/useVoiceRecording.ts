"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { showRecordingNotice } from "~/lib/recordingNotice";
import { recordingStoreAvailable } from "~/lib/recordingStore";
import { formatDuration, pickRecordingMimeType } from "~/lib/recordingTimeline";
import {
  prefersMp4Recording,
  startVoiceRecording,
  type RecordingRoomConfig,
  type VoiceRecording,
  type VoiceTap,
} from "~/lib/voiceRecorder";
import type { YouTubePlayerHandle } from "./useYouTubePlayer";

const MARK_INTERVAL_MS = 1000;
const PLAYING = 1;

interface UseVoiceRecordingParams {
  getVoiceTap: () => VoiceTap | null;
  player: YouTubePlayerHandle;
  // The singer's own turn with the pipeline on air and a video on stage
  active: boolean;
  videoId: string | null;
  title: string | null;
  config: RecordingRoomConfig;
}

interface UseVoiceRecordingReturn {
  mimeType: string | null;
  recording: boolean;
  elapsedSec: number;
  // Only a failed start; how the save ended goes to the recording notice, which outlives the turn
  problem: string | null;
  start: () => void;
  stop: () => void;
  // Call on every player state change, so pauses and seeks land on the timeline exactly
  notePlayerState: () => void;
}

// Opt-in recording of the singer's turn. It ends on stop, on the turn ending, on the
// video changing, on the page hiding and on unmount; every ending saves what it has.
export function useVoiceRecording({ getVoiceTap, player, active, videoId, title, config }: UseVoiceRecordingParams): UseVoiceRecordingReturn {
  const [mimeType, setMimeType] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const sessionRef = useRef<VoiceRecording | null>(null);
  const getVoiceTapRef = useRef(getVoiceTap);
  getVoiceTapRef.current = getVoiceTap;
  const latestRef = useRef({ videoId, title, config });
  latestRef.current = { videoId, title, config };

  useEffect(() => {
    if (typeof MediaRecorder === "undefined" || !recordingStoreAvailable()) return;
    setMimeType(pickRecordingMimeType((type) => MediaRecorder.isTypeSupported(type), prefersMp4Recording()));
  }, []);

  const mark = useCallback(async () => {
    const session = sessionRef.current;
    if (!session) return;
    const [state, time] = await Promise.all([player.getState(), player.getTime()]);
    session.mark(time.seconds, state === PLAYING, (Date.now() - time.readAt) / 1000);
  }, [player]);

  const stop = useCallback(() => {
    sessionRef.current?.stop();
  }, []);

  const start = useCallback(() => {
    const { videoId: currentVideoId, title: currentTitle, config: currentConfig } = latestRef.current;
    if (sessionRef.current || !mimeType || !currentVideoId) return;
    const tap = getVoiceTapRef.current();
    const session = tap && startVoiceRecording({
      tap,
      mimeType,
      videoId: currentVideoId,
      title: currentTitle,
      config: currentConfig,
      onSaved: () => showRecordingNotice(true, "Saved to My recordings on this device"),
      onFailed: (savedSec) => showRecordingNotice(false, savedSec > 0
        ? `Saved the first ${formatDuration(savedSec)} to My recordings. This device could not save the rest.`
        : "This device could not save the recording"),
      onEnded: () => {
        if (sessionRef.current !== session) return;
        sessionRef.current = null;
        setRecording(false);
      },
    });
    if (!session) {
      setProblem("Recording could not start on this device");
      return;
    }
    sessionRef.current = session;
    setRecording(true);
    setProblem(null);
    setElapsedSec(0);
    void mark();
  }, [mimeType, mark]);

  useEffect(() => {
    if (!recording) return;
    const interval = setInterval(() => {
      void mark();
      setElapsedSec(Math.floor(sessionRef.current?.elapsed() ?? 0));
    }, MARK_INTERVAL_MS);
    // A hidden page may be frozen or killed, and a backgrounded capture can stall the
    // context, so hiding ends the recording; the chunks already written are kept.
    const onHide = () => { if (document.visibilityState === "hidden") stop(); };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", stop);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", stop);
    };
  }, [recording, mark, stop]);

  useEffect(() => {
    if (!active) {
      stop();
      return;
    }
    setProblem(null);
  }, [active, stop]);

  useEffect(() => {
    const session = sessionRef.current;
    if (session && session.videoId !== videoId) session.stop();
  }, [videoId]);

  useEffect(() => { sessionRef.current?.setConfig(config); }, [config]);
  useEffect(() => { sessionRef.current?.setTitle(title); }, [title]);

  useEffect(() => () => sessionRef.current?.stop(), []);

  return { mimeType, recording, elapsedSec, problem, start, stop, notePlayerState: () => void mark() };
}
