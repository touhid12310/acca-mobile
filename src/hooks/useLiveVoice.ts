import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import { notifyToast } from '../contexts/NotificationContext';
import { ensureAiConsent } from '../services/aiConsent';
import chatService from '../services/chatService';
import { showPermissionSettingsAlert } from '../utils/permissions';

type AudioStudio = typeof import('@siteed/audio-studio');

// Native module: missing in Expo Go and in app builds made before it was added.
let audioStudio: AudioStudio | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  audioStudio = require('@siteed/audio-studio');
} catch {
  audioStudio = null;
}
const useRecorder = audioStudio?.useAudioRecorder ?? (() => null);

const SAMPLE_RATE = 16000;

type SonioxMessage = {
  tokens?: { text: string; is_final?: boolean }[];
  finished?: boolean;
  error_code?: number;
  error_message?: string;
};

type Live = {
  stopRequested: boolean;
  stop: () => void;
  finish: () => void;
};

/** 'live' = recording; 'fallback' = use the phone's engine; 'done' = handled, do nothing more. */
export type LiveVoiceStart = 'live' | 'fallback' | 'done';

const toBytes = (base64: string): ArrayBuffer => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
};

/**
 * Live voice input (Premium): streams the mic to Soniox with a one-recording
 * key from our API, so the words appear while the user speaks, in Bangla,
 * English or both mixed. The audio goes straight from the phone to Soniox
 * and is not stored (no file is written).
 */
export function useLiveVoice({
  onStart,
  onText,
  onEnd,
}: {
  onStart: () => void;
  /** The whole text of this recording so far. */
  onText: (text: string) => void;
  onEnd: () => void;
}) {
  const recorder = useRecorder();
  const liveRef = useRef<Live | null>(null);
  const planBlockedRef = useRef(false);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    // The mic must not keep listening once the user leaves the app.
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') liveRef.current?.stop();
    });
    return () => {
      subscription.remove();
      unmountedRef.current = true;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- the session running now
      liveRef.current?.finish();
    };
  }, []);

  // Back on the chat screen (e.g. after buying Premium on Billing): try live voice again.
  useFocusEffect(
    useCallback(() => {
      planBlockedRef.current = false;
    }, []),
  );

  const start = async (userId?: number | string | null): Promise<LiveVoiceStart> => {
    if (!recorder || !audioStudio || planBlockedRef.current || liveRef.current) return 'fallback';

    // Consent and the mic come first: the key below must be used within 60 s,
    // and someone reading the consent text for the first time can take longer.
    // The voice goes to a third-party AI (App Review 5.1.2(i)); "Not now" keeps the phone's engine.
    if (!(await ensureAiConsent(userId))) return 'fallback';

    const permission = await audioStudio.AudioStudioModule.requestPermissionsAsync();
    if (!permission?.granted) {
      if (permission?.canAskAgain === false) {
        showPermissionSettingsAlert(
          'Voice input is off',
          'Turn on Microphone for AccountE in Settings to speak your messages.',
        );
      } else {
        notifyToast.warning('Please allow the microphone to speak your messages.', {
          title: 'Permission needed',
        });
      }
      return 'done';
    }

    const response = await chatService.startVoiceSession();
    if (response.status === 402) planBlockedRef.current = true;
    const body = response.success ? response.data : undefined;
    const session = body && 'data' in body ? body.data : body;
    if (!session?.api_key) return 'fallback';

    // The screen closed or the app went away while we waited.
    if (unmountedRef.current || AppState.currentState !== 'active') return 'done';

    // Soniox takes a temporary key in the protocols list (same as the web app).
    const socket = new WebSocket(session.websocket_url, ['soniox-api-key', session.api_key]);
    const queue: ArrayBuffer[] = [];
    let finalText = '';
    let recorderStopped = false;
    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // An empty text frame tells Soniox the audio is over; it then sends the last words.
    const endStream = () => {
      if (ended || !recorderStopped || socket.readyState !== WebSocket.OPEN) return;
      ended = true;
      socket.send('');
    };

    const live: Live = {
      stopRequested: false,
      stop: () => {
        if (live.stopRequested) return;
        live.stopRequested = true;
        clearTimeout(timer);
        // Keep what we have if Soniox never sends its "finished" message.
        timer = setTimeout(live.finish, 5000);
        recorder
          .stopRecording()
          .catch(() => undefined)
          .finally(() => {
            recorderStopped = true;
            endStream();
          });
      },
      finish: () => {
        if (liveRef.current !== live) return;
        liveRef.current = null;
        clearTimeout(timer);
        if (!live.stopRequested) recorder.stopRecording().catch(() => undefined);
        if (socket.readyState <= WebSocket.OPEN) socket.close();
        onEnd();
      },
    };

    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          model: session.model,
          audio_format: 'pcm_s16le',
          sample_rate: SAMPLE_RATE,
          num_channels: 1,
          language_hints: session.language_hints,
        }),
      );
      // Audio recorded while connecting, so the first words aren't lost.
      queue.splice(0).forEach((chunk) => socket.send(chunk));
      endStream();
    };

    socket.onmessage = (event) => {
      let message: SonioxMessage;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.error_code) {
        if (!live.stopRequested) {
          notifyToast.error('Live voice stopped. Please try again.', { title: 'Voice input' });
        }
        live.finish();
        return;
      }
      // Final words arrive once; the rest is a guess that each message replaces.
      let interim = '';
      (message.tokens ?? []).forEach((token) => {
        if (token.is_final) finalText += token.text;
        else interim += token.text;
      });
      onText(finalText + interim);
      if (message.finished) live.finish();
    };

    socket.onclose = () => {
      if (liveRef.current === live && !live.stopRequested) {
        notifyToast.warning('Voice input stopped: the connection dropped.', { title: 'Voice input' });
      }
      live.finish();
    };

    liveRef.current = live;
    try {
      await recorder.startRecording({
        sampleRate: SAMPLE_RATE,
        channels: 1,
        encoding: 'pcm_16bit',
        interval: 250,
        output: { primary: { enabled: false } },
        onAudioStream: async ({ data }) => {
          if (ended || typeof data !== 'string') return;
          const chunk = toBytes(data);
          if (socket.readyState === WebSocket.OPEN) socket.send(chunk);
          else queue.push(chunk);
        },
      });
    } catch {
      liveRef.current = null;
      socket.onclose = null;
      socket.close();
      return 'fallback';
    }
    // The socket failed while the recorder was starting.
    if (liveRef.current !== live) {
      recorder.stopRecording().catch(() => undefined);
      return 'done';
    }

    onStart();
    // The key allows max_seconds of audio; wrap up just before it runs out.
    timer = setTimeout(live.stop, ((session.max_seconds || 120) - 2) * 1000);
    return 'live';
  };

  return {
    start,
    stop: () => liveRef.current?.stop(),
    isLive: () => liveRef.current !== null,
  };
}
