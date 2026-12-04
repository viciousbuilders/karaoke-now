"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePartySocket } from "./usePartySocket";
import { usePartyClock } from "./usePartyClock";
import { getClientId } from "~/lib/clientId";
import type { ChatMessage, ClientMessage, ParticipantStatus, RoomState, ServerMessage, VideoState } from "~/types/room";
import { createLogger } from "~/lib/logger";

const log = createLogger("RoomState");

interface UseRoomStateParams {
  roomCode: string;
  playerName: string;
  onRawMessage?: (msg: ServerMessage) => void;
}

export interface Reaction {
  id: string;
  from: string;
  fromName: string;
  emoji: string;
  timestamp: number;
  left: number; // random horizontal position (0-100%), set once at creation
}

export interface FloatingChatMessage extends ChatMessage {
  id: string;
}

interface UseRoomStateReturn {
  roomState: RoomState;
  myPeerId: string | null;
  isConnected: boolean;
  joinQueue: () => void;
  leaveQueue: () => void;
  finishSinging: () => void;
  isMyTurn: boolean;
  send: (msg: ClientMessage) => void;
  sendChat: (text: string) => void;
  sendStatusUpdate: (status: { isMuted: boolean; isSharingAudio: boolean; currentSong: string | null; browser?: string; lkIdentity?: string; isDeafened?: boolean }) => void;
  sendReaction: (emoji: string) => void;
  sendVideoLoad: (videoId: string) => void;
  sendVideoSync: (playing: boolean, videoTime: number, stalled?: boolean) => void;
  videoRef: React.RefObject<VideoState | null>;
  serverOffsetRef: React.RefObject<number>;
  clockSyncedRef: React.RefObject<boolean>;
  nameTaken: { name: string; suggestions: string[] } | null;
  clearNameTaken: () => void;
  chatMessages: ChatMessage[];
  floatingChatMessages: FloatingChatMessage[];
  participantStatus: Record<string, ParticipantStatus>;
  reactions: Reaction[];
  kicked: string | null;
  authRequired: boolean;
  authFailed: boolean;
  sendKick: (peerId: string) => void;
  sendTransferAdmin: (peerId: string) => void;
  sendSetPassword: (password: string | null) => void;
  sendAuth: (password: string) => void;
  sendSetRoomName: (name: string | null) => void;
  sendSetPublic: (isPublic: boolean) => void;
  sendRemoveFromQueue: (peerId: string) => void;
  sendSkipSinger: () => void;
}

const INITIAL_ROOM_STATE: RoomState = {
  participants: [],
  queue: [],
  currentSingerId: null,
  chatMessages: [],
  participantStatus: {},
  adminPeerId: null,
  isLocked: false,
  video: null,
  roomName: null,
  isPublic: false,
  flags: {},
};

export function useRoomState({
  roomCode,
  playerName,
  onRawMessage,
}: UseRoomStateParams): UseRoomStateReturn {
  const [roomState, setRoomState] = useState<RoomState>(INITIAL_ROOM_STATE);
  const [myPeerId, setMyPeerId] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [floatingChatMessages, setFloatingChatMessages] = useState<FloatingChatMessage[]>([]);
  const [participantStatus, setParticipantStatus] = useState<Record<string, ParticipantStatus>>({});
  const [reactions, setReactions] = useState<Reaction[]>([]);
  const [nameTaken, setNameTaken] = useState<{ name: string; suggestions: string[] } | null>(null);
  const [kicked, setKicked] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);
  const [clientId] = useState<string | null>(() => getClientId());
  const reactionIdRef = useRef(0);
  const floatingChatIdRef = useRef(0);
  const hasSentJoinRef = useRef(false);
  const onRawMessageRef = useRef(onRawMessage);

  useEffect(() => {
    onRawMessageRef.current = onRawMessage;
  }, [onRawMessage]);

  const hasReceivedInitialStateRef = useRef(false);
  const myPeerIdRef = useRef<string | null>(null);
  const sendRef = useRef<((msg: ClientMessage) => void) | null>(null);
  const closeSocketRef = useRef<(() => void) | null>(null);
  const handleTimeSyncRef = useRef<(t0: number, t1: number) => void>(() => {});

  // Timing fields land in a ref only: video-state arrives every ~2s and the drift
  // loop reads it there, so only identity changes are worth a re-render.
  const videoRef = useRef<VideoState | null>(null);
  const applyVideoState = useCallback((video: VideoState | null) => {
    const previous = videoRef.current;
    videoRef.current = video;
    const changed = (previous === null) !== (video === null)
      || previous?.videoId !== video?.videoId
      || previous?.playing !== video?.playing
      || previous?.loadedAt !== video?.loadedAt;
    if (changed) setRoomState((prev) => ({ ...prev, video }));
  }, []);

  const onMessage = useCallback((msg: ServerMessage) => {
    onRawMessageRef.current?.(msg);

    switch (msg.type) {
      case "ping":
        sendRef.current?.({ type: "pong" });
        return;
      case "room-state": {
        // Defensive defaults for fields that may be missing from older worker builds
        const state = {
          ...msg.state,
          chatMessages: msg.state.chatMessages ?? [],
          participantStatus: msg.state.participantStatus ?? {},
          queue: msg.state.queue ?? [],
          participants: msg.state.participants ?? [],
          adminPeerId: msg.state.adminPeerId ?? null,
          isLocked: msg.state.isLocked ?? false,
          video: msg.state.video ?? null,
          roomName: msg.state.roomName ?? null,
          isPublic: msg.state.isPublic ?? false,
          flags: msg.state.flags ?? {},
        };
        setRoomState(state);
        videoRef.current = state.video;
        // Landing in the roster is the only proof auth cleared, whether it came from a
        // correct password or the admin removing the password entirely
        const myId = myPeerIdRef.current;
        if (myId !== null && state.participants.some((p) => p.id === myId)) {
          setAuthRequired(false);
          setAuthFailed(false);
        }
        setParticipantStatus(state.participantStatus);
        // Only sync chat from room-state on first load (catch-up).
        // After that, chat arrives via individual "chat" events.
        if (!hasReceivedInitialStateRef.current) {
          setChatMessages(state.chatMessages);
          hasReceivedInitialStateRef.current = true;
        }
        break;
      }
      case "participant-status":
        setParticipantStatus((prev) => ({
          ...prev,
          [msg.peerId]: msg.status,
        }));
        break;
      case "peer-left":
        setParticipantStatus((prev) => {
          const next = { ...prev };
          delete next[msg.peerId];
          return next;
        });
        break;
      case "chat": {
        const chatMessage = { from: msg.from, fromName: msg.fromName, text: msg.text, timestamp: msg.timestamp };
        setChatMessages((prev) => {
          const updated = [...prev, chatMessage];
          if (updated.length > 100) {
            return updated.slice(-100);
          }
          return updated;
        });
        if (msg.from !== "system") {
          const floatingId = `chat-${++floatingChatIdRef.current}`;
          setFloatingChatMessages((prev) => [...prev, { ...chatMessage, id: floatingId }].slice(-3));
          setTimeout(() => {
            setFloatingChatMessages((prev) => prev.filter((message) => message.id !== floatingId));
          }, 4000);
        }
        break;
      }
      case "reaction": {
        const reactionId = `r-${++reactionIdRef.current}`;
        setReactions((prev) => {
          const left = Math.random() * 80 + 10; // 10-90%
          const next = [...prev, { id: reactionId, from: msg.from, fromName: msg.fromName, emoji: msg.emoji, timestamp: Date.now(), left }];
          return next.length > 20 ? next.slice(-20) : next;
        });
        // Remove this specific reaction by ID after 3 seconds
        setTimeout(() => {
          setReactions((prev) => prev.filter((r) => r.id !== reactionId));
        }, 3000);
        break;
      }
      case "video-state":
        applyVideoState(msg.video);
        break;
      case "time-sync":
        handleTimeSyncRef.current(msg.t0, msg.t1);
        break;
      case "name-taken":
        log.debug("Name taken:", msg.name, "suggestions:", msg.suggestions);
        setNameTaken({ name: msg.name, suggestions: msg.suggestions });
        break;
      case "you-joined":
        log.debug("My peer ID:", msg.peerId);
        myPeerIdRef.current = msg.peerId;
        setMyPeerId(msg.peerId);
        break;
      case "kicked":
        log.debug("Kicked by:", msg.by);
        setKicked(msg.by);
        // Stop the socket, otherwise it reconnects into the ban check forever
        closeSocketRef.current?.();
        break;
      case "auth-required":
        log.debug("Auth required for room");
        setAuthRequired(true);
        setAuthFailed(false);
        break;
      case "auth-failed":
        log.debug("Auth failed");
        setAuthFailed(true);
        break;
      case "admin-changed":
        log.debug("Admin changed to:", msg.name);
        setRoomState((prev) => ({ ...prev, adminPeerId: msg.peerId }));
        break;
      case "error":
        // Interpolated, not a detail: `app_error` carries the message and an Error's own
        // message, so a reason passed as a detail would report every server rejection as
        // the same empty event. The server's reasons are canned strings with no user data.
        log.error(`Server error: ${msg.message}`);
        break;
      default:
        break;
    }
  }, [applyVideoState]);

  const { send, isConnected, close } = usePartySocket({ roomCode, onMessage });
  sendRef.current = send;
  closeSocketRef.current = close;

  const { serverOffsetRef, clockSyncedRef, handleTimeSync } = usePartyClock(sendRef, isConnected);
  handleTimeSyncRef.current = handleTimeSync;

  // Send join message on connect and on name change
  const prevNameRef = useRef(playerName);
  useEffect(() => {
    if (!isConnected) return;
    // Send join on first connect or when name changes
    if (!hasSentJoinRef.current || prevNameRef.current !== playerName) {
      send({ type: "join", name: playerName, clientId: clientId ?? undefined });
      hasSentJoinRef.current = true;
      prevNameRef.current = playerName;
    }
  }, [isConnected, playerName, send, clientId]);

  // Reset flags if disconnected
  useEffect(() => {
    if (!isConnected) {
      hasSentJoinRef.current = false;
      hasReceivedInitialStateRef.current = false;
    }
  }, [isConnected]);

  const joinQueue = useCallback(() => {
    send({ type: "join-queue" });
  }, [send]);

  const leaveQueue = useCallback(() => {
    send({ type: "leave-queue" });
  }, [send]);

  const finishSinging = useCallback(() => {
    send({ type: "finish-singing" });
  }, [send]);

  const sendChat = useCallback((text: string) => {
    if (text.trim()) {
      send({ type: "chat", text });
    }
  }, [send]);

  const sendStatusUpdate = useCallback((status: { isMuted: boolean; isSharingAudio: boolean; currentSong: string | null; browser?: string; lkIdentity?: string; isDeafened?: boolean }) => {
    send({
      type: "status-update",
      isMuted: status.isMuted,
      isSharingAudio: status.isSharingAudio,
      currentSong: status.currentSong,
      browser: status.browser,
      lkIdentity: status.lkIdentity,
      isDeafened: status.isDeafened,
    });
  }, [send]);

  const sendReaction = useCallback((emoji: string) => {
    send({ type: "reaction", emoji });
  }, [send]);

  const sendVideoLoad = useCallback((videoId: string) => {
    send({ type: "video-load", videoId });
  }, [send]);

  const sendVideoSync = useCallback((playing: boolean, videoTime: number, stalled?: boolean) => {
    send({ type: "video-sync", playing, videoTime, videoId: videoRef.current?.videoId, stalled });
  }, [send]);

  const clearNameTaken = useCallback(() => {
    setNameTaken(null);
  }, []);

  const sendKick = useCallback((peerId: string) => {
    send({ type: "kick", peerId });
  }, [send]);

  const sendTransferAdmin = useCallback((peerId: string) => {
    send({ type: "transfer-admin", peerId });
  }, [send]);

  const sendSetPassword = useCallback((password: string | null) => {
    send({ type: "set-password", password });
  }, [send]);

  const sendAuth = useCallback((password: string) => {
    send({ type: "auth", password });
  }, [send]);

  const sendSetRoomName = useCallback((name: string | null) => {
    send({ type: "set-room-name", name });
  }, [send]);

  const sendSetPublic = useCallback((isPublic: boolean) => {
    send({ type: "set-public", isPublic });
  }, [send]);

  const sendRemoveFromQueue = useCallback((peerId: string) => {
    send({ type: "remove-from-queue", peerId });
  }, [send]);

  const sendSkipSinger = useCallback(() => {
    send({ type: "skip-singer" });
  }, [send]);

  const isMyTurn = myPeerId !== null && roomState.currentSingerId === myPeerId;

  return {
    roomState,
    myPeerId,
    isConnected,
    joinQueue,
    leaveQueue,
    finishSinging,
    isMyTurn,
    send,
    sendChat,
    sendStatusUpdate,
    sendReaction,
    sendVideoLoad,
    sendVideoSync,
    videoRef,
    serverOffsetRef,
    clockSyncedRef,
    nameTaken,
    clearNameTaken,
    chatMessages,
    floatingChatMessages,
    participantStatus,
    reactions,
    kicked,
    authRequired,
    authFailed,
    sendKick,
    sendTransferAdmin,
    sendSetPassword,
    sendAuth,
    sendSetRoomName,
    sendSetPublic,
    sendRemoveFromQueue,
    sendSkipSinger,
  };
}
