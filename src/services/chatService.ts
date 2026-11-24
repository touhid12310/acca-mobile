import { Platform } from 'react-native';

import API_CONFIG, { apiRequest, buildApiUrl, getAuthToken } from '../config/api';
import { ChatMessage, ExpenseCandidate, Category, Account, ApiResponse } from '../types';
import { uploadPart } from '../utils/uploadPart';

interface SendMessageParams {
  message?: string;
  file?: {
    uri: string;
    name: string;
    type: string;
  };
  chatDate?: string;
  categories?: Array<{
    id: number;
    name: string;
    type: string;
    subcategories?: Array<{ id: number; name: string }>;
  }>;
  paymentMethods?: Array<{ id: number; name: string }>;
}

interface SendMessageResponse {
  success: boolean;
  data?: {
    user: ChatMessage;
    assistant: ChatMessage;
  };
  message?: string;
}

export interface VoiceSession {
  api_key: string;
  websocket_url: string;
  model: string;
  language_hints: string[];
  max_seconds: number;
}

interface TranscribeResponse {
  success: boolean;
  data?: {
    text: string;
  };
  message?: string;
}

export const chatService = {
  getMessages: async (chatDate?: string): Promise<ApiResponse<ChatMessage[]>> => {
    const token = await getAuthToken();
    const endpoint = chatDate
      ? `${API_CONFIG.ENDPOINTS.CHAT_MESSAGES}?date=${encodeURIComponent(chatDate)}`
      : API_CONFIG.ENDPOINTS.CHAT_MESSAGES;

    return apiRequest<ChatMessage[]>(endpoint, {
      method: 'GET',
      token,
    });
  },

  /**
   * "Dismiss" on a chat "Record on loan" card (C8): the API notes it in the
   * message's `metadata.loan_entries_dismissed[]` so the card stays gone on
   * every device. Recording goes through POST /loans/{id}/payment instead.
   */
  dismissLoanEntry: async (
    messageId: string | number,
    index: number,
  ): Promise<ApiResponse<unknown>> => {
    const token = await getAuthToken();
    return apiRequest<unknown>(
      `${API_CONFIG.ENDPOINTS.CHAT_MESSAGES}/${encodeURIComponent(String(messageId))}/loan-entries/${index}/dismiss`,
      {
        method: 'POST',
        token,
      },
    );
  },

  /**
   * The backend passes all of this to Google Gemini, so callers must get
   * ensureAiConsent() first (App Review 5.1.2(i)).
   */
  sendMessage: async ({
    message,
    file,
    chatDate,
    categories,
    paymentMethods,
  }: SendMessageParams): Promise<ApiResponse<SendMessageResponse>> => {
    const token = await getAuthToken();

    if (!token) {
      return {
        success: false,
        status: 401,
        error: 'Authentication required',
      };
    }

    const formData = new FormData();

    // Lets the assistant answer "how do I…" with the mobile tabs rather than
    // the web sidebar. See resolveClientPlatform() on the backend.
    formData.append('platform', Platform.OS);

    if (message) {
      formData.append('message', message);
    }

    if (chatDate) {
      formData.append('chat_date', chatDate);
    }

    if (file) {
      formData.append('file', uploadPart(file));
    }

    if (categories && categories.length > 0) {
      formData.append('categories', JSON.stringify(categories));
    }

    if (paymentMethods && paymentMethods.length > 0) {
      formData.append('payment_methods', JSON.stringify(paymentMethods));
    }

    try {
      const response = await fetch(buildApiUrl(API_CONFIG.ENDPOINTS.CHAT_MESSAGES), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: formData,
      });

      const data = await response.json();

      return {
        success: response.ok,
        status: response.status,
        data,
      };
    } catch (error) {
      return {
        success: false,
        status: 500,
        error: error instanceof Error ? error.message : 'Network error',
      };
    }
  },

  saveExpense: async (
    messageId: string | number,
    expense: ExpenseCandidate
  ): Promise<ApiResponse<void>> => {
    const token = await getAuthToken();
    return apiRequest<void>(
      `${API_CONFIG.ENDPOINTS.CHAT_SAVE_EXPENSE}/${messageId}/save-expense`,
      {
        method: 'POST',
        body: JSON.stringify({ expense }),
        token,
      }
    );
  },

  /** A short-lived Soniox key for one live recording (Premium); 402 / 503 mean "use the phone's engine". */
  startVoiceSession: async (): Promise<ApiResponse<VoiceSession>> => {
    const token = await getAuthToken();
    return apiRequest<VoiceSession>(API_CONFIG.ENDPOINTS.CHAT_VOICE_SESSION, {
      method: 'POST',
      token,
    });
  },

  transcribeAudio: async (audioFile: {
    uri: string;
    name: string;
    type: string;
  }): Promise<ApiResponse<TranscribeResponse>> => {
    const token = await getAuthToken();

    if (!token) {
      return {
        success: false,
        status: 401,
        error: 'Authentication required',
      };
    }

    const formData = new FormData();
    formData.append('audio', uploadPart(audioFile));

    try {
      const response = await fetch(buildApiUrl(API_CONFIG.ENDPOINTS.CHAT_TRANSCRIBE), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: formData,
      });

      const data = await response.json();

      return {
        success: response.ok,
        status: response.status,
        data,
      };
    } catch (error) {
      return {
        success: false,
        status: 500,
        error: error instanceof Error ? error.message : 'Network error',
      };
    }
  },
};

export default chatService;
