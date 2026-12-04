"use client";

import { useCallback, useEffect, useRef } from "react";

import { computeSyncAction } from "~/lib/syncMath";
import {
  configAt,
  replayLevels,
  voiceTargetFor,
  type ConfigEvent,
  type RecordingConfig,
  type TimelineRun,
} from "~/lib/recordingTimeline";
import type { YouTubePlayerHandle } from "./useYouTubePlayer";

const TICK_MS = 250;
const PLAYING = 1;
const GAIN_RAMP_SEC = 0.015;

export interface ReplayTrack {
  id: string;
  runs: TimelineRun[];
  durationSec: number;
  offsetMs: number;
  balanceDb: number;
  config: RecordingConfig;
  events: ConfigEvent[];
}

interface UseVoiceReplayParams {
  player: YouTubePlayerHandle;
  playerReady: boolean;
  audioRef: React.RefObject<HTMLAudioElement | null>;
  gainRef: React.RefObject<GainNode | null>;
  track: ReplayTrack | null;
}

// The video is the clock: the voice is armed only by the player's own playing event for
// the current recording, so a load still showing the previous video cannot start it.
export function useVoiceReplay({ player, playerReady, audioRef, gainRef, track }: UseVoiceReplayParams): { onPlayerState: (state: number) => void } {
  const trackRef = useRef(track);
  trackRef.current = track;
  const persistTicksRef = useRef(0);
  const appliedRef = useRef<{ id: string; music: number; voice: number } | null>(null);
  const armedIdRef = useRef<string | null>(null);
  const tickRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!playerReady) return;
    let live = true;

    const applyLevels = (current: ReplayTrack, recordingPosition: number) => {
      const levels = replayLevels(configAt(current.config, current.events, recordingPosition), current.balanceDb);
      const applied = appliedRef.current?.id === current.id ? appliedRef.current : null;
      if (applied?.music !== levels.music) player.setVolume(levels.music);
      const gain = gainRef.current;
      if (gain && applied?.voice !== levels.voice) {
        gain.gain.setTargetAtTime(levels.voice, gain.context.currentTime, GAIN_RAMP_SEC);
      }
      appliedRef.current = { id: current.id, ...levels };
    };

    const tick = async () => {
      const current = trackRef.current;
      const audio = audioRef.current;
      if (!audio) return;
      const state = await player.getState();
      if (!live) return;
      // A load still pending when listen back closed must never play in the parked box
      if (!current) {
        if (state === PLAYING) player.pause();
        return;
      }
      if (state !== PLAYING || armedIdRef.current !== current.id) {
        if (!audio.paused) audio.pause();
        return;
      }
      const { seconds, readAt } = await player.getTime();
      // YouTube's own speed control moves the video clock, so the voice follows that rate
      const videoRate = await player.getPlaybackRate();
      if (!live || trackRef.current?.id !== current.id) return;
      const videoTime = seconds + Math.max(0, Date.now() - readAt) / 1000;
      const target = voiceTargetFor(current.runs, videoTime, current.offsetMs, audio.paused ? null : audio.currentTime, current.durationSec);
      if (target === null) {
        if (!audio.paused) audio.pause();
        return;
      }
      applyLevels(current, target - current.offsetMs / 1000);

      if (audio.paused) {
        persistTicksRef.current = 0;
        audio.playbackRate = videoRate;
        audio.currentTime = target;
        void audio.play().catch(() => {});
        return;
      }

      const decision = computeSyncAction(target, audio.currentTime, true, persistTicksRef.current);
      persistTicksRef.current = decision.persistTicks;
      switch (decision.action.kind) {
        case "seek":
          audio.playbackRate = videoRate;
          audio.currentTime = decision.action.target;
          return;
        case "nudge":
          if (audio.playbackRate !== videoRate * decision.action.rate) audio.playbackRate = videoRate * decision.action.rate;
          return;
        case "reset-rate":
          if (audio.playbackRate !== videoRate) audio.playbackRate = videoRate;
          return;
        case "none":
          return;
      }
    };

    let ticking = false;
    const run = () => {
      if (ticking) return;
      ticking = true;
      void tick().finally(() => { ticking = false; });
    };
    tickRef.current = run;
    const interval = setInterval(run, TICK_MS);
    return () => {
      live = false;
      tickRef.current = null;
      clearInterval(interval);
      audioRef.current?.pause();
    };
  }, [playerReady, player, audioRef, gainRef]);

  const onPlayerState = useCallback((state: number) => {
    if (state === PLAYING) {
      armedIdRef.current = trackRef.current?.id ?? null;
      tickRef.current?.();
      return;
    }
    audioRef.current?.pause();
  }, [audioRef]);

  return { onPlayerState };
}
