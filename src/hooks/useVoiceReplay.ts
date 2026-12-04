"use client";

import { useCallback, useEffect, useRef } from "react";

import {
  configAt,
  followVoice,
  replayLevels,
  VOICE_FOLLOW_RESET,
  type ConfigEvent,
  type RecordingConfig,
  type TimelineRun,
  type VoiceFollow,
} from "~/lib/recordingTimeline";
import type { YouTubePlayerHandle } from "./useYouTubePlayer";

const TICK_MS = 250;
const PLAYING = 1;
const GAIN_RAMP_SEC = 0.015;

export interface ReplayTrack {
  id: string;
  videoId: string;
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
export function useVoiceReplay({ player, playerReady, audioRef, gainRef, track }: UseVoiceReplayParams): { onPlayerState: (state: number) => void; restart: () => void } {
  const trackRef = useRef(track);
  trackRef.current = track;
  const followRef = useRef<{ id: string | null; follow: VoiceFollow }>({ id: null, follow: VOICE_FOLLOW_RESET });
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
      const [{ seconds, readAt }, videoRate, playingVideoId] = await Promise.all([
        player.getTime(),
        // YouTube's own speed control moves the video clock, so the voice follows that rate
        player.getPlaybackRate(),
        player.getPlayingVideoId(),
      ]);
      if (!live || trackRef.current?.id !== current.id) return;
      // The controls can start a suggested video, and this voice was sung to one song only
      if (playingVideoId && playingVideoId !== current.videoId) {
        if (!audio.paused) audio.pause();
        return;
      }
      const videoTime = seconds + Math.max(0, Date.now() - readAt) / 1000;
      const audioEnd = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number.POSITIVE_INFINITY;
      const memory = followRef.current.id === current.id ? followRef.current.follow : VOICE_FOLLOW_RESET;
      const { step, position, follow } = followVoice(
        current.runs,
        videoTime,
        current.offsetMs,
        Math.min(current.durationSec, audioEnd),
        { paused: audio.paused, time: audio.currentTime },
        memory,
      );
      followRef.current = { id: current.id, follow };
      if (position !== null) applyLevels(current, position);

      switch (step.kind) {
        case "pause":
          if (!audio.paused) audio.pause();
          return;
        case "start":
          audio.playbackRate = videoRate;
          audio.currentTime = step.target;
          void audio.play().catch(() => {});
          return;
        case "seek":
          audio.playbackRate = videoRate;
          audio.currentTime = step.target;
          return;
        case "nudge":
          if (audio.playbackRate !== videoRate * step.rate) audio.playbackRate = videoRate * step.rate;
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

  // A new listen back starts from the top, so the last take heard is no longer a hint
  const restart = useCallback(() => {
    armedIdRef.current = null;
    followRef.current = { id: null, follow: VOICE_FOLLOW_RESET };
  }, []);

  return { onPlayerState, restart };
}
