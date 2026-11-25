import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import {
  View,
  StyleSheet,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  TouchableOpacity,
  Image,
  Keyboard,
} from "react-native";
import {
  Text,
  Surface,
  IconButton,
  ActivityIndicator,
  Button,
  Portal,
  Divider,
} from "react-native-paper";
import DialogModal from "../../src/components/common/DialogModal";
import { SafeAreaView } from "react-native-safe-area-context";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Crown, Mic, Paperclip, ScanLine, SendHorizontal, Sparkles, Square } from "lucide-react-native";
import * as ImagePicker from "expo-image-picker";
import { useCameraPermissions } from "expo-camera";
import { pickFromLibrary } from "../../src/utils/imagePicker";
import * as DocumentPicker from "expo-document-picker";
import { router } from "expo-router";
import { ThemedDatePicker } from "../../src/components/ui/ThemedDatePicker";

import { useTheme } from "../../src/contexts/ThemeContext";
import { useCurrency } from "../../src/contexts/CurrencyContext";
import { useAuth } from "../../src/contexts/AuthContext";
import { notifyToast } from "../../src/contexts/NotificationContext";
import { BrandStrip, BrandText } from "../../src/components";
import { ASSISTANT_NAME, AssistantHeader } from "../../src/components/chat/AssistantHeader";
import { AssistantStart } from "../../src/components/chat/AssistantStart";
import {
  LoanEntryCards,
  getLoanEntryCandidates,
  useLoanEntryMemory,
} from "../../src/components/chat/LoanEntryCard";
import { CameraCaptureModal } from "../../src/components/common/CameraCaptureModal";
import { useAssistantSuggestions, type AssistantSuggestion } from "../../src/hooks/useAssistantSuggestions";
import { useLiveVoice } from "../../src/hooks/useLiveVoice";
import {
  compatibleImagePickerOptions,
  uploadFileFromAsset,
} from "../../src/utils/uploads";
import chatService from "../../src/services/chatService";
import categoryService from "../../src/services/categoryService";
import accountService from "../../src/services/accountService";
import { withFlow } from "../../src/services/appExitMonitor";
import { ensureAiConsent } from "../../src/services/aiConsent";
import { showPermissionSettingsAlert } from "../../src/utils/permissions";
import { buildFileUrl } from "../../src/config/api";
import {
  ChatMessage,
  ExpenseCandidate,
  Category,
  Account,
} from "../../src/types";
import {
  toDateInputValue,
  todayDateInputValue,
} from "../../src/utils/date";
import { NativeTextInput as RNTextInput } from "../../src/components/ui/SafeTextInput";
import type { TextInput as RNTextInputRef } from "react-native";

type SpeechRecognitionModuleType = {
  addListener: (
    eventName: string,
    listener: (event: any) => void,
  ) => { remove: () => void };
  abort: () => void;
  stop: () => void;
  start: (options: Record<string, unknown>) => void;
  isRecognitionAvailable: () => boolean;
  getPermissionsAsync: () => Promise<{ granted: boolean; canAskAgain?: boolean }>;
  requestPermissionsAsync: () => Promise<{ granted: boolean; canAskAgain?: boolean }>;
  // Android-only: prompt the OS to download an offline voice model for a
  // locale. Optional — not present on every version/platform.
  androidTriggerOfflineModelDownload?: (options: {
    locale: string;
  }) => Promise<unknown>;
  setAudioSessionActiveIOS?: (
    value: boolean,
    options?: { notifyOthersOnDeactivation: boolean },
  ) => void;
};

/**
 * Pull the most useful message out of a failed apiRequest/chatService result.
 * The Laravel body lands in `data`, the transport error in `error`.
 */
const apiErrorMessage = (
  result: { data?: unknown; error?: string; message?: string } | undefined,
  fallback: string,
): string =>
  (result?.data as { message?: string } | undefined)?.message ||
  result?.message ||
  result?.error ||
  fallback;

let SpeechRecognitionModule: SpeechRecognitionModuleType | null = null;

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const speechRecognitionPackage = require("expo-speech-recognition");
  SpeechRecognitionModule =
    (speechRecognitionPackage?.ExpoSpeechRecognitionModule as SpeechRecognitionModuleType | null) ??
    null;
} catch (error) {
  SpeechRecognitionModule = null;
}

type CategorySelection = {
  category_id: number;
  subcategory_id: number | null;
};

/** True when the AI did something with the message: a table, a draft, a loan
 *  card, a report or a lookup in the user's data. Only those are worth
 *  offering again as a starter card; a request it could not do ("download my
 *  statement as a PDF") or a failed reply is not (QA AE-26). */
const replyDidSomething = (assistant?: ChatMessage | null): boolean => {
  const meta = (assistant?.metadata ?? {}) as Record<string, unknown>;
  if (meta.ai_error) return false;
  const filled = (value: unknown) =>
    Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== false;
  return [
    "structured_data",
    "expense_candidates",
    "loan_entry_candidates",
    "report",
    "transaction_summary",
    "tool_execution",
  ].some((key) => filled(meta[key]));
};

/* Category name matching, ported from the web app
   (TransactionManager.normalizeCategoryLabel / resolveCategorySelection).
   The AI answers with category NAMES, not ids, so an exact string compare
   missed anything with different casing, punctuation or "&" vs "and" — which
   is why chat prefills used to open with an empty category picker. */
const normalizeCategoryLabel = (value?: string | null): string => {
  if (!value || typeof value !== "string") return "";
  return value
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
};

/** "Food > Groceries", "Food/Groceries", "Food: Groceries" → ["Food", "Groceries"] */
const splitCategoryPath = (value?: string | null): string[] => {
  if (!value || typeof value !== "string") return [];
  return value
    .split(/>|\/|->|:/)
    .map((part) => part.trim())
    .filter(Boolean);
};

/**
 * Resolve a category by id first, then by name (parent > child path, then a
 * direct parent match, then a subcategory match anywhere).
 */
const resolveCategorySelection = (
  categories: Category[] | undefined,
  selection: {
    category_id?: number | null;
    subcategory_id?: number | null;
    categoryName?: string | null;
  },
): CategorySelection | null => {
  if (!selection || !Array.isArray(categories) || categories.length === 0) {
    return null;
  }

  const { category_id: categoryId, subcategory_id: subcategoryId } = selection;

  if (subcategoryId) {
    for (const category of categories) {
      const match = (category.subcategories || []).find(
        (subcategory) => String(subcategory.id) === String(subcategoryId),
      );
      if (match) {
        return { category_id: category.id, subcategory_id: match.id };
      }
    }
  }

  if (categoryId) {
    const match = categories.find(
      (category) => String(category.id) === String(categoryId),
    );
    if (match) {
      return { category_id: match.id, subcategory_id: null };
    }
  }

  const categoryName = selection.categoryName;
  if (!categoryName || typeof categoryName !== "string") return null;

  const pathParts = splitCategoryPath(categoryName);
  if (pathParts.length >= 2) {
    const parentKey = normalizeCategoryLabel(pathParts[0]);
    const childKey = normalizeCategoryLabel(pathParts[1]);
    for (const category of categories) {
      if (normalizeCategoryLabel(category.name) !== parentKey) continue;
      const subMatch = (category.subcategories || []).find(
        (subcategory) => normalizeCategoryLabel(subcategory.name) === childKey,
      );
      if (subMatch) {
        return { category_id: category.id, subcategory_id: subMatch.id };
      }
    }
  }

  const normalizedName = normalizeCategoryLabel(categoryName);
  if (!normalizedName) return null;

  const directMatch = categories.find(
    (category) => normalizeCategoryLabel(category.name) === normalizedName,
  );
  if (directMatch) {
    return { category_id: directMatch.id, subcategory_id: null };
  }

  for (const category of categories) {
    const subMatch = (category.subcategories || []).find(
      (subcategory) => normalizeCategoryLabel(subcategory.name) === normalizedName,
    );
    if (subMatch) {
      return { category_id: category.id, subcategory_id: subMatch.id };
    }
  }

  return null;
};

/**
 * Resolve the category the AI put on ONE line item ({ category, subcategory }
 * names, or ids when the backend already matched them). Web parity:
 * resolveReceiptItemCategory.
 */
const resolveItemCategory = (
  categories: Category[] | undefined,
  item: any,
): CategorySelection | null => {
  const byId = resolveCategorySelection(categories, {
    category_id: item?.category_id,
    subcategory_id: item?.subcategory_id,
  });
  if (byId) return byId;

  const categoryName =
    typeof item?.category === "string" ? item.category.trim() : "";
  const subcategoryName =
    typeof item?.subcategory === "string" ? item.subcategory.trim() : "";

  if (categoryName && subcategoryName) {
    const withSub = resolveCategorySelection(categories, {
      categoryName: `${categoryName} > ${subcategoryName}`,
    });
    if (withSub) return withSub;
  }
  if (categoryName) {
    return resolveCategorySelection(categories, { categoryName });
  }
  if (subcategoryName) {
    return resolveCategorySelection(categories, {
      categoryName: subcategoryName,
    });
  }
  return null;
};

// Helper to ensure absolute URL for images - converts localhost to CDN URL
const ensureAbsoluteUrl = (value?: string): string | null => {
  if (!value || typeof value !== "string") return null;
  // Return local URIs as-is (file://, content://, blob:, data:)
  if (
    value.startsWith("blob:") ||
    value.startsWith("data:") ||
    value.startsWith("file:") ||
    value.startsWith("content:") ||
    value.startsWith("ph://") ||
    value.startsWith("assets-library:")
  ) {
    return value;
  }

  return buildFileUrl(value);
};

// Helper to extract attachment from a message
const getMessageAttachment = (
  message: ChatMessage,
): { url: string; name: string; isImage: boolean } | null => {
  const metadata = message.metadata || {};

  // Prefer full URLs (file_url/receipt_url) over raw paths. Backend returns
  // file_url as the full https://cdn.accounte.com/... URL after the R2
  // migration; if we picked image_path first, ensureAbsoluteUrl would prepend
  // the api origin and produce a broken https://api.accounte.com/... URL.
  const candidates = [
    message.file_url,
    (metadata as any).receipt_url,
    message.image_path,
    (metadata as any).receipt_path,
  ].filter(Boolean);

  for (const candidate of candidates) {
    const url = ensureAbsoluteUrl(candidate);
    if (url) {
      const fileName =
        message.file_name || (metadata as any).receipt_name || "attachment";
      const mimeType = (
        message.file_mime ||
        (metadata as any).receipt_mime ||
        ""
      ).toLowerCase();
      const normalizedUrl = url.split("?")[0];
      const isImage =
        mimeType.startsWith("image/") ||
        /\.(jpg|jpeg|png|gif|webp|heic)$/i.test(fileName) ||
        /\.(jpg|jpeg|png|gif|webp|heic)$/i.test(normalizedUrl);
      return { url, name: fileName, isImage };
    }
  }
  return null;
};

// Helper to find related attachment for an assistant message.
// Returns the attachment from the *nearest preceding user message* only
// (i.e. the turn that this assistant reply is answering). We no longer
// walk further back — that was causing old receipt images to appear
// next to newer candidates, and the same old image to be passed on Save.
const findRelatedAttachment = (
  targetMessage: ChatMessage,
  allMessages: ChatMessage[],
): { url: string; name: string; isImage: boolean } | null => {
  // First check if the target message itself has an attachment
  const directAttachment = getMessageAttachment(targetMessage);
  if (directAttachment) return directAttachment;

  // Find the index of the target message
  const targetIndex = allMessages.findIndex((m) => m.id === targetMessage.id);
  if (targetIndex === -1) return null;

  // Only consider the nearest prior user turn. If that user sent a file,
  // show it with the candidates. If not, don't show a stale older image.
  for (let i = targetIndex - 1; i >= 0; i--) {
    const msg = allMessages[i];
    if (msg.is_user) {
      return getMessageAttachment(msg);
    }
    // If we hit another assistant before any user, keep walking (defensive).
  }

  return null;
};

const normalizeTranscriptText = (value?: string): string => {
  if (!value) {
    return "";
  }
  return value.replace(/\s+/g, " ").trim();
};

const mergeTranscriptText = (
  existingText: string,
  incomingText: string,
): string => {
  const existing = normalizeTranscriptText(existingText);
  const incoming = normalizeTranscriptText(incomingText);

  if (!incoming) {
    return existing;
  }

  if (!existing) {
    return incoming;
  }

  if (existing === incoming || existing.endsWith(incoming)) {
    return existing;
  }

  if (incoming.startsWith(existing)) {
    return incoming;
  }

  const existingWords = existing.split(" ");
  const incomingWords = incoming.split(" ");
  const maxOverlap = Math.min(existingWords.length, incomingWords.length);

  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    const tail = existingWords.slice(-overlap).join(" ").toLowerCase();
    const head = incomingWords.slice(0, overlap).join(" ").toLowerCase();

    if (tail === head) {
      const suffix = incomingWords.slice(overlap).join(" ");
      return normalizeTranscriptText(`${existing} ${suffix}`);
    }
  }

  return normalizeTranscriptText(`${existing} ${incoming}`);
};

const combineInputAndTranscript = (
  baseText: string,
  transcriptText: string,
): string => {
  const base = normalizeTranscriptText(baseText);
  const transcript = normalizeTranscriptText(transcriptText);

  if (!base) {
    return transcript;
  }

  if (!transcript) {
    return base;
  }

  return `${base} ${transcript}`;
};

const getCandidateIdentity = (candidate: ExpenseCandidate): string => {
  const merchant = (candidate.merchant_name || "").trim().toLowerCase();
  const date = (candidate.date || "").trim().toLowerCase();
  const type = (candidate.type || "").trim().toLowerCase();
  const category = (candidate.category || "").trim().toLowerCase();
  const paymentMethod = (
    candidate.payment_method_label ||
    candidate.payment_method ||
    ""
  )
    .toString()
    .trim()
    .toLowerCase();
  const notes = (candidate.notes || "").trim().toLowerCase();
  const numericAmount =
    typeof candidate.amount === "string"
      ? parseFloat(candidate.amount)
      : candidate.amount;
  const amount =
    typeof numericAmount === "number" && Number.isFinite(numericAmount)
      ? numericAmount.toFixed(2)
      : "0.00";

  const semanticIdentity = [
    merchant,
    amount,
    date,
    type,
    category,
    paymentMethod,
    notes,
  ]
    .filter(Boolean)
    .join("|");

  // Use semantic fields for dedupe. Fall back to id only if everything is empty.
  if (semanticIdentity) {
    return semanticIdentity;
  }

  return candidate.id ? `id:${candidate.id}` : "";
};

const normalizeChatMessageResponse = (payload: any): ChatMessage[] => {
  if (!payload) return [];

  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.messages)) return payload.messages;
  if (Array.isArray(payload?.data?.data)) return payload.data.data;
  if (Array.isArray(payload?.data?.messages)) return payload.data.messages;
  if (Array.isArray(payload?.data?.data?.data)) return payload.data.data.data;

  const queue: any[] = [payload];
  const visited = new Set<any>();

  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      return current;
    }

    Object.values(current).forEach((value) => {
      if (value && typeof value === "object") {
        queue.push(value);
      }
    });
  }

  return [];
};

/**
 * Replies end with a "Source: …" line naming the data behind the numbers.
 * Split it off so it renders as a small muted line, not part of the answer.
 */
const splitSourceLine = (
  text?: string | null,
): { body: string | null | undefined; source: string | null } => {
  const match = /\n\s*(Source:[^\n]*)\s*$/.exec(text || "");
  if (!match) return { body: text, source: null };
  return { body: (text || "").slice(0, match.index).trimEnd(), source: match[1] };
};

const TEXT_SEND_STATUSES = [
  "Sending to AI...",
  "Reading your message...",
  "Understanding request...",
  "Thinking...",
  "Analyzing details...",
  "Checking context...",
  "Preparing response...",
  "Organizing results...",
  "Writing reply...",
  "Almost ready...",
];

const FILE_SEND_STATUSES = [
  "Uploading file...",
  "Sending to AI...",
  "Reading document...",
  "Scanning details...",
  "Extracting information...",
  "Analyzing content...",
  "Matching categories...",
  "Preparing transaction...",
  "Reviewing results...",
  "Almost ready...",
];

/** How long each "Analyzing content..." style status stays on screen. */
const SEND_STATUS_INTERVAL_MS = 3000;

// Column kinds for the numbers in chat tables (headers come from
// ChatToolbox / ChatController). Anything unknown stays a plain number:
// only money gets the currency symbol (QA AE-27).
const PERCENT_HEADER = /%|percent/i;
const COUNT_HEADER =
  /^(transactions?|count|qty|quantity|copies|items?|rows|records|entries|payments left.*|.*\bdays?\b.*|weekday|month|year)$/i;
const MONEY_HEADER =
  /amount|income|expense|net|total|balance|original|remaining|target|saved|budgeted|spent|price|payment|needed|per day|cost|fee|owed|paid|extra|value|limit/i;
// Comparison tables (Metric | Current | Previous | Change) hold one metric
// per row; the "Transactions" row is a count.
const COMPARISON_HEADER = /^(current|previous|change)$/i;

const formatPlainNumber = (value: number, maxDigits = 2) =>
  value.toLocaleString(undefined, { maximumFractionDigits: maxDigits });

const formatTableNumber = (
  value: number,
  header: string | undefined,
  row: Record<string, unknown> | undefined,
  formatAmount: (amount: number) => string,
): string => {
  const name = String(header ?? "").trim();
  if (PERCENT_HEADER.test(name)) return `${formatPlainNumber(value, 1)}%`;
  // "Per day left" (budgets) is money, though it names a day.
  if (/per (day|week|month)/i.test(name)) return formatAmount(value);
  if (COUNT_HEADER.test(name)) return formatPlainNumber(value, 0);
  if (COMPARISON_HEADER.test(name)) {
    const metric = String(row?.Metric ?? row?.metric ?? "").trim();
    if (COUNT_HEADER.test(metric) || PERCENT_HEADER.test(metric)) {
      return PERCENT_HEADER.test(metric)
        ? `${formatPlainNumber(value, 1)}%`
        : formatPlainNumber(value, 0);
    }
    return formatAmount(value);
  }
  if (MONEY_HEADER.test(name)) return formatAmount(value);
  return formatPlainNumber(value);
};

export default function ChatScreen() {
  const { colors, isDark } = useTheme();
  const { formatAmount, currencySymbol, currency } = useCurrency();
  const { token, user } = useAuth();
  const profilePictureUri = (() => {
    if (!user) return null;
    const direct =
      (user as any)?.profile_picture_url || (user as any)?.profile_picture;
    if (!direct || typeof direct !== "string") return null;
    if (direct.startsWith("http://") || direct.startsWith("https://")) {
      return direct;
    }
    return buildFileUrl(direct);
  })();
  const queryClient = useQueryClient();
  const flatListRef = useRef<FlatList>(null);
  const inputRef = useRef<RNTextInputRef>(null);
  const voiceBaseInputRef = useRef("");
  const voiceFinalTranscriptRef = useRef("");
  const voiceInterimTranscriptRef = useRef("");
  const voiceStopRequestedRef = useRef(false);
  const previewTapLockTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastHistoryErrorRef = useRef<string | null>(null);
  // Set while the AI consent question is up, so a quick second tap can't
  // send the same message twice once the user agrees.
  const consentPendingRef = useRef(false);

  // Empty = the assistant start screen (greeting + starter cards).
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const { suggestions, remember } = useAssistantSuggestions(user?.id, currencySymbol, currency);
  // Loan cards this phone already recorded or dismissed (C8).
  const { memory: loanEntryMemory, remember: rememberLoanEntry } = useLoanEntryMemory(user?.id);
  // Kept out of `messages` on purpose: a history refetch replaces that array
  // wholesale, which would blow the notice away moments after it appears.
  const [upgradeNotice, setUpgradeNotice] = useState<ChatMessage | null>(null);
  const [inputText, setInputText] = useState("");
  const [selectedFile, setSelectedFile] = useState<{
    uri: string;
    name: string;
    type: string;
  } | null>(null);
  // Open in-app camera: "attach" puts the photo in the box, "scan" sends it.
  const [cameraMode, setCameraMode] = useState<"attach" | "scan" | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [isSending, setIsSending] = useState(false);
  const [sendingHasFile, setSendingHasFile] = useState(false);
  const [sendStatusIndex, setSendStatusIndex] = useState(0);
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [previewVisible, setPreviewVisible] = useState(false);
  const [previewCandidate, setPreviewCandidate] =
    useState<ExpenseCandidate | null>(null);
  const [isOpeningTransactionModal, setIsOpeningTransactionModal] =
    useState(false);
  const [selectedChatDate, setSelectedChatDate] = useState<string>(
    todayDateInputValue(),
  );

  // When the chat date changes we are looking at a different conversation
  // thread, so any "last file" from the previous date is irrelevant.
  useEffect(() => {
    setLastUploadedFileUri(undefined);
  }, [selectedChatDate]);
  const [showChatDatePicker, setShowChatDatePicker] = useState(false);

  // Structured tables (e.g. receipt products) render collapsed to the first few
  // rows so the Preview & Save button stays reachable without long scrolling.
  // A per-table "See more/less" toggle expands them. Keyed by `${msgId}-${tIdx}`.
  const [expandedTables, setExpandedTables] = useState<Set<string>>(new Set());
  const toggleTableExpanded = (key: string) => {
    setExpandedTables((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const applyVoiceTextToInput = useCallback(() => {
    const voiceText = mergeTranscriptText(
      voiceFinalTranscriptRef.current,
      voiceInterimTranscriptRef.current,
    );
    setInputText(
      combineInputAndTranscript(voiceBaseInputRef.current, voiceText),
    );
  }, []);

  // Live voice (Soniox, Premium). The phone's own engine below is the fallback.
  const voiceStartingRef = useRef(false);
  const liveVoice = useLiveVoice({
    onStart: useCallback(() => {
      setIsRecording(true);
      setIsTranscribing(false);
    }, []),
    onText: useCallback(
      (text: string) => {
        voiceInterimTranscriptRef.current = text;
        applyVoiceTextToInput();
      },
      [applyVoiceTextToInput],
    ),
    onEnd: useCallback(() => {
      voiceFinalTranscriptRef.current = mergeTranscriptText(
        voiceFinalTranscriptRef.current,
        voiceInterimTranscriptRef.current,
      );
      voiceInterimTranscriptRef.current = "";
      applyVoiceTextToInput();
      setIsRecording(false);
      setIsTranscribing(false);
    }, [applyVoiceTextToInput]),
  });

  useEffect(() => {
    if (!SpeechRecognitionModule) {
      return;
    }

    const startSub = SpeechRecognitionModule.addListener("start", () => {
      setIsRecording(true);
      setIsTranscribing(false);
    });

    const resultSub = SpeechRecognitionModule.addListener(
      "result",
      (event: any) => {
        const transcript = normalizeTranscriptText(
          event?.results?.[0]?.transcript,
        );
        if (!transcript) {
          return;
        }

        if (event?.isFinal) {
          voiceFinalTranscriptRef.current = mergeTranscriptText(
            voiceFinalTranscriptRef.current,
            transcript,
          );
          voiceInterimTranscriptRef.current = "";
        } else {
          voiceInterimTranscriptRef.current = transcript;
        }

        applyVoiceTextToInput();
      },
    );

    const endSub = SpeechRecognitionModule.addListener("end", () => {
      setIsRecording(false);
      setIsTranscribing(false);
      voiceFinalTranscriptRef.current = mergeTranscriptText(
        voiceFinalTranscriptRef.current,
        voiceInterimTranscriptRef.current,
      );
      voiceInterimTranscriptRef.current = "";
      applyVoiceTextToInput();
      voiceStopRequestedRef.current = false;
      // The recognizer leaves the iOS audio session active, so music or a
      // podcast it paused never resumes. Release it ('end' follows errors too).
      if (Platform.OS === "ios") {
        try {
          SpeechRecognitionModule?.setAudioSessionActiveIOS?.(false, {
            notifyOthersOnDeactivation: true,
          });
        } catch {
          // Session busy (a new recognition is starting) — leave it.
        }
      }
    });

    const errorSub = SpeechRecognitionModule.addListener(
      "error",
      (event: any) => {
        setIsRecording(false);
        setIsTranscribing(false);
        voiceFinalTranscriptRef.current = mergeTranscriptText(
          voiceFinalTranscriptRef.current,
          voiceInterimTranscriptRef.current,
        );
        voiceInterimTranscriptRef.current = "";
        applyVoiceTextToInput();

        if (
          !voiceStopRequestedRef.current &&
          event?.error !== "aborted" &&
          event?.error !== "no-speech"
        ) {
          const errMsg = String(event?.message || "");
          const languageNotDownloaded =
            event?.error === "language-not-supported" ||
            /not yet downloaded|language.*download|download.*language/i.test(
              errMsg,
            );

          if (languageNotDownloaded) {
            // The device's offline voice model isn't installed. Kick off the
            // download and tell the user to retry, instead of a raw error.
            notifyToast.warning(
              "Your phone needs the English voice pack. Starting the download now — tap the mic again in a few seconds.",
              { title: "Voice pack downloading" },
            );
            try {
              SpeechRecognitionModule?.androidTriggerOfflineModelDownload?.({
                locale: "en-US",
              });
            } catch {
              // best-effort — nothing more we can do here
            }
          } else {
            notifyToast.error(
              event?.message || "Unable to transcribe your speech right now.",
              { title: "Voice input error" },
            );
          }
        }

        voiceStopRequestedRef.current = false;
      },
    );

    return () => {
      startSub.remove();
      resultSub.remove();
      endSub.remove();
      errorSub.remove();
    };
  }, [applyVoiceTextToInput]);

  useEffect(() => {
    return () => {
      if (previewTapLockTimeoutRef.current) {
        clearTimeout(previewTapLockTimeoutRef.current);
        previewTapLockTimeoutRef.current = null;
      }
      try {
        SpeechRecognitionModule?.abort();
      } catch (error) {
        // no-op
      }
    };
  }, []);

  // Keep the latest message in view when the keyboard opens. The composer's
  // position is left entirely to the platform — see the note on the input
  // Surface for why we no longer offset it ourselves.
  useEffect(() => {
    const keyboardDidShowListener = Keyboard.addListener(
      Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow",
      () => {
        setTimeout(() => {
          flatListRef.current?.scrollToEnd({ animated: true });
        }, 100);
      },
    );

    return () => {
      keyboardDidShowListener.remove();
    };
  }, []);

  // Helper function to prepare transaction params for navigation (like web app)
  // Build the line items for a single candidate: use its own items when
  // present, otherwise synthesize one line from merchant + amount (mirrors the
  // web app). Shared by the single- and merged-candidate save paths.
  const buildCandidateItems = (
    candidate: ExpenseCandidate,
  ): Array<{
    name: string;
    quantity: number;
    price: number;
    total: number;
    category_id: number | null;
    subcategory_id: number | null;
  }> => {
    // Category the AI assigned to the candidate as a whole — used for rows the
    // AI did not categorise individually. Without this every row opened with an
    // empty picker (the form only backfills from the TRANSACTION-level category,
    // which is candidate #1's when several candidates are merged).
    const candidateCategory = resolveCategorySelection(categoriesData, {
      category_id: candidate.category_id,
      subcategory_id: candidate.subcategory_id,
      categoryName: candidate.category,
    });

    if (Array.isArray(candidate.items) && candidate.items.length > 0) {
      return candidate.items.map((item, index) => {
        const quantity = item.quantity || 1;
        const price = item.price || 0;
        const total = item.total || quantity * price;
        // Per-item categories win over the candidate's own — one receipt can
        // mix Groceries and Household lines (web parity).
        const itemCategory = resolveItemCategory(categoriesData, item);
        const resolved = itemCategory ?? candidateCategory;
        return {
          name: item.name || candidate.merchant_name || `Item ${index + 1}`,
          quantity,
          price,
          total,
          category_id: resolved?.category_id ?? null,
          subcategory_id: resolved?.subcategory_id ?? null,
        };
      });
    }
    const amount = candidate.amount || 0;
    return [
      {
        name: candidate.merchant_name || "Item",
        quantity: 1,
        price: amount,
        total: amount,
        category_id: candidateCategory?.category_id ?? null,
        subcategory_id: candidateCategory?.subcategory_id ?? null,
      },
    ];
  };

  const prepareTransactionParams = (
    candidate: ExpenseCandidate,
    receiptUri?: string,
    chatMessageId?: string | number | null,
  ) => {
    const merchantName = candidate.merchant_name || "Unknown";
    const amount = candidate.amount || 0;
    const transactionType = candidate.type || "expense";
    const date = candidate.date || selectedChatDate;
    const notes = candidate.notes || "";

    // Resolve the transaction-level category by id, then by name. The old
    // exact-string compare only matched a top-level name typed verbatim, so
    // anything like "Food & Dining" vs "Food and Dining", or a
    // "Parent > Child" path, arrived with no category selected.
    const resolvedCategory = resolveCategorySelection(categoriesData, {
      category_id: candidate.category_id,
      subcategory_id: candidate.subcategory_id,
      categoryName: candidate.category,
    });
    const categoryId = resolvedCategory?.category_id ?? candidate.category_id;
    const subcategoryId =
      resolvedCategory?.subcategory_id ?? candidate.subcategory_id;
    // The card / wallet the API matched on a receipt (C7) comes first.
    let accountId =
      (candidate as { payment_method_account_id?: number | null }).payment_method_account_id ||
      candidate.payment_method_id;

    // If payment_method_id not provided but payment_method name is, try to match from loaded accounts
    if (!accountId && candidate.payment_method && paymentMethodsData) {
      const paymentName = (candidate.payment_method as string)
        .toLowerCase()
        .trim();
      for (const acc of paymentMethodsData) {
        if (acc.account_name.toLowerCase().trim() === paymentName) {
          accountId = acc.id;
          break;
        }
      }
    }

    // Prepare items - if candidate has items, use them; otherwise create a default item
    const itemsToSend = buildCandidateItems(candidate);

    // Determine file type from URI
    let receiptType = "";
    let receiptName = "receipt";
    if (receiptUri) {
      const lowerUri = receiptUri.toLowerCase();
      if (lowerUri.includes(".pdf")) {
        receiptType = "pdf";
        receiptName = "receipt.pdf";
      } else if (lowerUri.includes(".csv")) {
        receiptType = "csv";
        receiptName = "receipt.csv";
      } else if (lowerUri.match(/\.(jpg|jpeg|png|gif|webp|heic)/)) {
        receiptType = "image";
        receiptName = "receipt.jpg";
      } else {
        receiptType = "image"; // Default to image for most cases
        receiptName = "receipt.jpg";
      }
    }

    return {
      type: transactionType,
      amount: amount.toString(),
      merchant_name: merchantName,
      description: "",
      date: date,
      category_id: categoryId?.toString() || "",
      subcategory_id: subcategoryId?.toString() || "",
      account_id: accountId?.toString() || "",
      notes: notes,
      items: JSON.stringify(itemsToSend),
      receipt_uri: receiptUri || "",
      receipt_type: receiptType,
      receipt_name: receiptName,
      chat_message_id: chatMessageId ? String(chatMessageId) : "",
    };
  };

  // Merge every candidate in one message into a SINGLE transaction whose items
  // grid holds all the lines (e.g. "Zattgroup: laptop 50k, Ali Imam laptop 50k,
  // office supplies 40k" → one Income transaction, 3 items, ৳140,000). The first
  // candidate supplies the transaction-level header (type, date, merchant,
  // category, payment method); the amount is the sum of every line item.
  const prepareMergedTransactionParams = (
    candidateList: ExpenseCandidate[],
    receiptUri?: string,
    chatMessageId?: string | number | null,
  ) => {
    const base = prepareTransactionParams(
      candidateList[0],
      receiptUri,
      chatMessageId,
    );
    const mergedItems = candidateList.flatMap((candidate) =>
      buildCandidateItems(candidate),
    );
    const total = mergedItems.reduce((sum, item) => sum + (item.total || 0), 0);
    return {
      ...base,
      amount: total.toString(),
      items: JSON.stringify(mergedItems),
    };
  };

  // Fetch categories for context
  const { data: categoriesData } = useQuery({
    queryKey: ["categories", "forChat"],
    queryFn: async () => {
      const result = await categoryService.getAll(undefined, true);
      if (result.success && result.data) {
        // Handle nested response structure
        const payload = result.data as any;
        if (Array.isArray(payload)) return payload;
        if (Array.isArray(payload.data)) return payload.data;
        if (Array.isArray(payload.data?.data)) return payload.data.data;
      }
      return [];
    },
    enabled: !!token,
  });

  // Fetch payment methods for context
  const { data: paymentMethodsData } = useQuery({
    queryKey: ["paymentMethods", "forChat"],
    queryFn: async () => {
      const result = await accountService.getPaymentMethods();
      if (result.success && result.data) {
        // Handle nested response structure
        const payload = result.data as any;
        if (Array.isArray(payload)) return payload;
        if (Array.isArray(payload.data)) return payload.data;
        if (Array.isArray(payload.data?.data)) return payload.data.data;
      }
      return [];
    },
    enabled: !!token,
  });

  // Fetch chat history
  const {
    data: messagesData,
    isLoading: isLoadingHistory,
    isFetching: isFetchingHistory,
    error: messagesHistoryError,
  } = useQuery({
    queryKey: ["chat", "messages", selectedChatDate],
    retry: false,
    queryFn: async () => {
      const result = await chatService.getMessages(selectedChatDate);
      const payload = result.data as any;
      if (!result.success || payload?.success === false) {
        throw new Error(
          payload?.message ||
            result.error ||
            "Unable to load chat history for this date.",
        );
      }

      return normalizeChatMessageResponse(payload);
    },
    enabled: !!token,
  });

  // A notice belongs to the day it was raised on.
  useEffect(() => {
    setUpgradeNotice(null);
  }, [selectedChatDate]);

  // Update messages when history loads
  useEffect(() => {
    if (!messagesData) {
      return;
    }

    if (messagesData.length > 0) {
      setMessages(messagesData);
      return;
    }

    setMessages([]);
  }, [messagesData]);

  useEffect(() => {
    if (!messagesHistoryError) {
      lastHistoryErrorRef.current = null;
      return;
    }

    const message =
      messagesHistoryError instanceof Error
        ? messagesHistoryError.message
        : "Unable to load chat history for this date.";

    if (lastHistoryErrorRef.current === message) {
      return;
    }

    lastHistoryErrorRef.current = message;
    notifyToast.error(message, { title: "Chat date error" });
  }, [messagesHistoryError]);

  // Send message mutation
  const sendMessageMutation = useMutation({
    mutationFn: async ({
      message,
      file,
      chatDate,
    }: {
      message?: string;
      file?: { uri: string; name: string; type: string };
      chatDate?: string;
    }) => {
      const categoryContext = categoriesData?.map((cat: Category) => ({
        id: cat.id,
        name: cat.name,
        type: cat.type,
        subcategories: cat.subcategories?.map(
          (sub: { id: number; name: string }) => ({
            id: sub.id,
            name: sub.name,
          }),
        ),
      }));

      const paymentMethodContext = paymentMethodsData?.map((acc: Account) => ({
        id: acc.id,
        name: acc.account_name,
      }));

      return chatService.sendMessage({
        message,
        file,
        chatDate,
        categories: categoryContext,
        paymentMethods: paymentMethodContext,
      });
    },
    onSuccess: (result, variables) => {
      if (result.success && result.data) {
        const data = result.data as {
          success?: boolean;
          data?: { user?: ChatMessage; assistant?: ChatMessage };
        };
        if (data.success && data.data?.user && data.data?.assistant) {
          const realUser = data.data.user;
          const serverFile =
            realUser.file_url ||
            realUser.image_path ||
            (realUser.metadata as any)?.receipt_url ||
            (realUser.metadata as any)?.receipt_path;
          if (serverFile) {
            // Upgrade the fallback tracker to the durable server URL for this turn.
            setLastUploadedFileUri(serverFile);
          }
          setMessages((prev) => [
            ...prev,
            realUser,
            data.data!.assistant!,
          ]);
        }
      }
      if (!result.success) {
        // Nothing was persisted, and refetching here would drop the user's own
        // optimistic bubble — leaving the upgrade notice floating on its own.
        return;
      }

      queryClient.invalidateQueries({
        queryKey: [
          "chat",
          "messages",
          variables.chatDate || todayDateInputValue(),
        ],
      });
    },
  });

  // The upgrade notice rides at the end of the thread but lives outside
  // `messages` so a history refetch cannot drop it.
  const threadMessages = useMemo(
    () => (upgradeNotice ? [...messages, upgradeNotice] : messages),
    [messages, upgradeNotice],
  );

  // Scroll to bottom
  const scrollToBottom = useCallback(() => {
    setTimeout(() => {
      flatListRef.current?.scrollToEnd({ animated: true });
    }, 100);
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [threadMessages, scrollToBottom]);

  useEffect(() => {
    if (!isSending) {
      setSendStatusIndex(0);
      return undefined;
    }

    const statuses = sendingHasFile ? FILE_SEND_STATUSES : TEXT_SEND_STATUSES;
    const intervalId = setInterval(() => {
      // Hold on the last status instead of wrapping — restarting at
      // "Uploading file..." on a slow request reads as if it began again.
      setSendStatusIndex((current) => Math.min(current + 1, statuses.length - 1));
    }, SEND_STATUS_INTERVAL_MS);

    return () => clearInterval(intervalId);
  }, [isSending, sendingHasFile]);

  // AI chat is Premium-only, so a free user's send comes back 402
  // (SUBSCRIPTION_REQUIRED) and a spent allowance comes back 429 — both used to
  // resolve quietly and leave the thread with no reply at all. Answer in the
  // thread instead, with an assistant bubble that carries an Upgrade CTA.
  const appendUpgradeNotice = useCallback(
    (result: { status?: number; data?: unknown } | undefined): boolean => {
      const payload = (result?.data ?? {}) as { code?: string; message?: string };
      const quotaReached =
        result?.status === 429 || payload.code === "SUBSCRIPTION_QUOTA_REACHED";
      const needsUpgrade =
        result?.status === 402 || payload.code === "SUBSCRIPTION_REQUIRED";

      if (!needsUpgrade && !quotaReached) {
        return false;
      }

      setUpgradeNotice({
        id: `upgrade-${Date.now()}`,
        is_user: false,
        message:
          payload.message ||
          (quotaReached
            ? "You have used up your AI allowance for this period. Upgrade your package to keep going."
            : "AI chat is part of Premium. Upgrade your package to chat with your books."),
        created_at: `${selectedChatDate}T${new Date().toTimeString().slice(0, 8)}`,
        metadata: { upgrade_required: true },
      });

      return true;
    },
    [selectedChatDate],
  );

  // Handle sending message
  /** Send the box, or — from a starter card — a given text and/or file. */
  const handleSend = async (override?: { text?: string; file?: typeof selectedFile }) => {
    const messageText = (override?.text ?? inputText).trim();
    const file = override && "file" in override ? override.file ?? null : selectedFile;
    if (isSending || consentPendingRef.current || (!messageText && !file)) return;

    // Messages and attachments go to Google Gemini (App Review 5.1.2(i)), so
    // nothing is sent until the user agrees. "Not now" keeps the draft.
    consentPendingRef.current = true;
    let allowed = false;
    try {
      allowed = await ensureAiConsent(user?.id);
    } finally {
      consentPendingRef.current = false;
    }
    if (!allowed) {
      // A scanned receipt waits in the box rather than being lost.
      if (override?.file) setSelectedFile(override.file);
      return;
    }

    setSendingHasFile(Boolean(file));
    setSendStatusIndex(0);
    setIsSending(true);

    // Track uploaded file URI for receipt (any file type).
    // Only set when this send actually carries a file; otherwise clear so that
    // later text-only turns don't accidentally inherit a previous receipt via
    // the narrow last-fallback paths.
    if (file) {
      setLastUploadedFileUri(file.uri);
    } else {
      setLastUploadedFileUri(undefined);
    }

    setInputText("");
    setSelectedFile(null);
    setUpgradeNotice(null);

    // Add optimistic user message with file info
    const tempUserMessage: ChatMessage = {
      id: `temp-${Date.now()}`,
      is_user: true,
      message: messageText,
      file_url: file?.uri,
      file_name: file?.name,
      file_mime: file?.type,
      created_at: `${selectedChatDate}T${new Date().toTimeString().slice(0, 8)}`,
    };
    setMessages((prev) => [...prev, tempUserMessage]);

    try {
      const result = await sendMessageMutation.mutateAsync({
        message: messageText || undefined,
        file: file || undefined,
        chatDate: selectedChatDate,
      });

      // chatService never throws — it resolves with success:false — so a
      // rejected send used to leave the user staring at their own message with
      // no reply at all. Surface it instead.
      if (!result.success) {
        if (!appendUpgradeNotice(result)) {
          notifyToast.error(
            apiErrorMessage(result, "Failed to send message. Please try again."),
          );
        }
      } else if (messageText && !file) {
        // Starter cards echo back only what the AI could act on (AE-26).
        const reply = (result.data as { data?: { assistant?: ChatMessage } } | undefined)?.data
          ?.assistant;
        if (replyDidSomething(reply)) remember(messageText);
      }
    } catch (error) {
      notifyToast.error("Failed to send message. Please try again.");
    } finally {
      setIsSending(false);
    }
  };

  // Handle image picker
  const handlePickImage = async () => {
    Keyboard.dismiss();
    // iOS opens the system photo picker, which needs no library permission;
    // asking anyway showed a needless prompt and left the paperclip dead
    // after "Don't Allow".
    if (Platform.OS !== "ios") {
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== "granted") {
        notifyToast.warning(
          "Please grant camera roll access to upload images.",
          { title: "Permission needed" },
        );
        return;
      }
    }

    const result = await pickFromLibrary(
      compatibleImagePickerOptions,
    );

    if (!result.canceled && result.assets[0]) {
      setSelectedFile(
        uploadFileFromAsset(result.assets[0], `image-${Date.now()}.jpg`),
      );
    }
  };

  // Handle camera. Photos come from the in-app camera, never the phone's
  // camera app: Android can kill AccountE while that app is open, and tapping
  // ✓ then restarted AccountE on Home without the photo.
  const openCamera = async (mode: "attach" | "scan") => {
    Keyboard.dismiss();
    if (!cameraPermission?.granted) {
      const permission = await requestCameraPermission();
      if (!permission.granted) {
        if (permission.canAskAgain === false) {
          showPermissionSettingsAlert(
            "Camera access is off",
            "Turn on Camera for AccountE in Settings to take photos of receipts.",
          );
        } else {
          notifyToast.warning("Please grant camera access to take photos.", {
            title: "Permission needed",
          });
        }
        return;
      }
    }
    setCameraMode(mode);
  };

  const handleTakePhoto = () => {
    void openCamera("attach");
  };

  // "Scan a receipt" card: one tap from camera to reading it. The photo goes
  // to the AI as soon as it is taken, so the AI consent comes first.
  const handleScanReceipt = async () => {
    if (!(await ensureAiConsent(user?.id))) return;
    await openCamera("scan");
  };

  const handleCameraPhoto = (photo: NonNullable<typeof selectedFile>) => {
    const mode = cameraMode;
    setCameraMode(null);
    if (mode === "scan") {
      void handleSend({ text: "Read this receipt", file: photo });
    } else {
      setSelectedFile(photo);
    }
  };

  // Questions go straight to the assistant; a log example lands in the box to edit,
  // so a stock "Lunch 450" is never recorded by accident.
  const handleSuggestion = (suggestion: AssistantSuggestion) => {
    if (suggestion.action === "send") {
      void handleSend({ text: suggestion.prompt, file: null });
      return;
    }
    handleQuickAction(suggestion.prompt);
  };

  // Handle document picker
  const handlePickDocument = async () => {
    try {
      const result = await withFlow("file picker", () =>
        DocumentPicker.getDocumentAsync({
          type: ["application/pdf", "text/csv", "image/*"],
          copyToCacheDirectory: true,
        }),
      );

      if (!result.canceled && result.assets[0]) {
        const asset = result.assets[0];
        setSelectedFile({
          uri: asset.uri,
          name: asset.name,
          type: asset.mimeType || "application/octet-stream",
        });
      }
    } catch (error) {
      // Document picker cancelled or failed
    }
  };

  // Handle voice recording
  const startRecording = async () => {
    // Starting takes a moment; the spinner covers it and a second tap is ignored.
    if (voiceStartingRef.current) return;
    voiceStartingRef.current = true;
    // The spoken words are written into the box, and SafeTextInput remounts a
    // focused box on every write — the keyboard would close and reopen each time.
    Keyboard.dismiss();
    voiceBaseInputRef.current = normalizeTranscriptText(inputText);
    voiceFinalTranscriptRef.current = "";
    voiceInterimTranscriptRef.current = "";
    setIsTranscribing(true);
    try {
      if ((await liveVoice.start(user?.id)) !== "fallback") return;
    } finally {
      voiceStartingRef.current = false;
      // Live voice listens before start() returns; a quick stop's "Finishing" stays.
      if (!liveVoice.isLive()) setIsTranscribing(false);
    }

    try {
      if (!SpeechRecognitionModule) {
        notifyToast.warning(
          "Speech recognition needs a development build. Run npx expo run:android or npx expo run:ios.",
          { title: "Voice unavailable" },
        );
        return;
      }

      if (!SpeechRecognitionModule.isRecognitionAvailable()) {
        notifyToast.warning(
          "Speech recognition is not available on this device.",
          { title: "Not available" },
        );
        return;
      }

      // Asking again when already allowed still flashes Android's permission screen.
      let permission = await SpeechRecognitionModule.getPermissionsAsync();
      if (!permission.granted) {
        permission = await SpeechRecognitionModule.requestPermissionsAsync();
      }
      if (!permission.granted) {
        if (permission.canAskAgain === false) {
          showPermissionSettingsAlert(
            "Voice input is off",
            "Turn on Microphone and Speech Recognition for AccountE in Settings to speak your messages.",
          );
        } else {
          notifyToast.warning(
            "Please grant microphone and speech recognition permissions.",
            { title: "Permission needed" },
          );
        }
        return;
      }

      voiceBaseInputRef.current = normalizeTranscriptText(inputText);
      voiceFinalTranscriptRef.current = "";
      voiceInterimTranscriptRef.current = "";
      voiceStopRequestedRef.current = false;

      setIsRecording(true);
      setIsTranscribing(false);

      SpeechRecognitionModule.start({
        lang: "en-US",
        interimResults: true,
        continuous: true,
        maxAlternatives: 1,
        addsPunctuation: true,
        // Use network (cloud) recognition instead of the on-device engine so
        // it doesn't fail on phones that haven't downloaded the en-US voice
        // pack ("language supported but not yet downloaded"). The error
        // handler still triggers a pack download as a fallback.
        requiresOnDeviceRecognition: false,
      });
    } catch (error) {
      setIsRecording(false);
      setIsTranscribing(false);
      notifyToast.error("Failed to start voice transcription.");
    }
  };

  const stopRecording = () => {
    if (!isRecording) return;
    try {
      voiceStopRequestedRef.current = true;
      setIsTranscribing(true);
      SpeechRecognitionModule?.stop();
    } catch (error) {
      voiceStopRequestedRef.current = false;
      setIsRecording(false);
      setIsTranscribing(false);
      notifyToast.error("Failed to stop voice transcription.");
    }
  };

  const toggleRecording = () => {
    if (liveVoice.isLive()) {
      setIsTranscribing(true);
      liveVoice.stop();
    } else if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  };

  // Handle quick action
  const handleQuickAction = (action: string) => {
    setInputText(action);
    inputRef.current?.focus();
  };

  const isTodayChatDate = selectedChatDate === todayDateInputValue();
  const selectedChatDateLabel = isTodayChatDate
    ? "Today"
    : new Date(`${selectedChatDate}T00:00:00`).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
      });

  const handleOpenChatDatePicker = () => {
    // The pill sits outside the list, so tapping it keeps the composer
    // focused; on iOS the keyboard would then cover the calendar's buttons.
    Keyboard.dismiss();
    setShowChatDatePicker(true);
  };

  const handleChatDateConfirm = (date: Date) => {
    setShowChatDatePicker(false);
    setSelectedChatDate(toDateInputValue(date));
  };

  const handleResetChatDateToToday = () => {
    setSelectedChatDate(todayDateInputValue());
  };

  // Track receipt for preview modal
  const [previewReceiptUrl, setPreviewReceiptUrl] = useState<
    string | undefined
  >();

  // Last file the user uploaded in this chat session. Used only as a narrow
  // optimistic fallback for a candidate that was just produced from the send
  // we haven't fully reconciled into the messages list yet. The per-candidate
  // receipt resolution (getCandidateReceiptUri) prefers the actual preceding
  // user message's attachment so older images don't leak to newer "Preview & Save".
  const [lastUploadedFileUri, setLastUploadedFileUri] = useState<
    string | undefined
  >();

  const [previewSourceMessageId, setPreviewSourceMessageId] = useState<
    string | number | null
  >(null);

  // Handle preview candidate
  const openPreview = (
    candidate: ExpenseCandidate,
    receiptUrl?: string,
    sourceMessageId?: string | number | null,
  ) => {
    setPreviewCandidate(candidate);
    setPreviewReceiptUrl(receiptUrl);
    setPreviewSourceMessageId(sourceMessageId ?? null);
    setPreviewVisible(true);
  };

  /**
   * Pull structured tables out of an assistant message. Backend tools
   * (report/lookup/top categories/etc.) populate metadata.structured_data
   * with one or more table descriptors that we render inline below the prose.
   */
  const getStructuredTables = (message: ChatMessage): any[] => {
    const tables = (message?.metadata as any)?.structured_data;
    return Array.isArray(tables) ? tables.filter((t) => t && Array.isArray(t.rows)) : [];
  };

  /**
   * Returns the report/lookup summary if this assistant message came from a
   * tool result (period_summary, transactions_lookup, top_categories, etc.).
   * That summary carries the date range + filters the AI used; we use it to
   * deep-link the user to the Transactions screen pre-filtered.
   */
  const getToolSummary = (message: ChatMessage): any | null => {
    const meta = (message?.metadata as any) || {};
    return meta.report ?? meta.transaction_summary ?? null;
  };

  const handleViewTransactions = (summary: any) => {
    if (!summary) return;
    const dateFrom = summary?.start || summary?.range?.start || null;
    const dateTo = summary?.end || summary?.range?.end || null;
    const txnType = summary?.transaction_type || null;
    const categoryName = summary?.category?.name || summary?.category_name || null;
    const searchTerm = summary?.search || null;
    const amountMin =
      summary?.amount_min !== undefined && summary?.amount_min !== null
        ? String(summary.amount_min)
        : null;
    const amountMax =
      summary?.amount_max !== undefined && summary?.amount_max !== null
        ? String(summary.amount_max)
        : null;
    const accountName = summary?.account?.name || null;

    const params: Record<string, string> = {};
    if (dateFrom) params.dateFrom = dateFrom;
    if (dateTo) params.dateTo = dateTo;
    if (txnType) params.type = txnType;
    if (categoryName) params.category = categoryName;
    if (searchTerm) params.search = searchTerm;
    if (amountMin) params.amountMin = amountMin;
    if (amountMax) params.amountMax = amountMax;
    if (accountName) params.account = accountName;

    router.push({ pathname: "/(tabs)/transactions", params });
  };

  // Parse expense candidates from message metadata
  const getExpenseCandidates = (message: ChatMessage): ExpenseCandidate[] => {
    if (!message.metadata?.expense_candidates) return [];
    const rawCandidates = Array.isArray(message.metadata.expense_candidates)
      ? message.metadata.expense_candidates
      : [];

    const seen = new Set<string>();
    const uniqueCandidates: ExpenseCandidate[] = [];

    for (const candidate of rawCandidates) {
      const identity = getCandidateIdentity(candidate);
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      uniqueCandidates.push(candidate);
    }

    return uniqueCandidates;
  };

  const getCandidateReceiptUri = (
    messageId: string | number,
  ): string | undefined => {
    const msgIndex = messages.findIndex((msg) => msg.id === messageId);
    if (msgIndex <= 0) {
      // Edge: the candidate appeared before we have history (very fresh send).
      // The local URI captured at send time is the only thing available yet.
      return lastUploadedFileUri;
    }

    // Walk back to the *nearest prior user message* (the turn that produced this assistant reply).
    // Take only its attachment (if any). Never pull an image from an older turn.
    for (let i = msgIndex - 1; i >= 0; i -= 1) {
      const prevMsg = messages[i];
      if (prevMsg.is_user) {
        const fileUrl =
          prevMsg.file_url ||
          prevMsg.image_path ||
          (prevMsg.metadata as any)?.receipt_path ||
          (prevMsg.metadata as any)?.receipt_url ||
          (prevMsg.metadata as any)?.image_url ||
          (prevMsg as any).image ||
          (prevMsg as any).attachment_url;

        if (fileUrl) {
          return ensureAbsoluteUrl(fileUrl) || fileUrl;
        }
        // Nearest preceding user message had no attachment → this candidate has none.
        return undefined;
      }
    }

    return undefined;
  };

  const lockPreviewTap = () => {
    setIsOpeningTransactionModal(true);
    if (previewTapLockTimeoutRef.current) {
      clearTimeout(previewTapLockTimeoutRef.current);
    }
    previewTapLockTimeoutRef.current = setTimeout(() => {
      setIsOpeningTransactionModal(false);
      previewTapLockTimeoutRef.current = null;
    }, 900);
  };

  // Render message
  const renderMessage = ({ item: message }: { item: ChatMessage }) => {
    const isUser = message.is_user;
    const candidates = getExpenseCandidates(message);
    const loanCandidates = !isUser ? getLoanEntryCandidates(message.metadata) : [];
    const tables = !isUser ? getStructuredTables(message) : [];
    const toolSummary = !isUser ? getToolSummary(message) : null;
    const attachment = getMessageAttachment(message);
    // For assistant messages with candidates, find the related user attachment
    const relatedAttachment =
      !isUser && candidates.length > 0
        ? findRelatedAttachment(message, messages)
        : null;
    const displayAttachment = attachment || relatedAttachment;
    const hasImageAttachment = Boolean(displayAttachment?.isImage);
    const { body: messageBody, source: messageSource } = isUser
      ? { body: message.message, source: null }
      : splitSourceLine(message.message);

    return (
      <View
        style={[
          styles.messageContainer,
          isUser
            ? styles.userMessageContainer
            : styles.assistantMessageContainer,
        ]}
      >
        {/* Avatar */}
        {!isUser && (
          <View
            style={[
              styles.avatar,
              { backgroundColor: colors.primaryContainer },
            ]}
          >
            <Sparkles size={20} color={colors.primary} strokeWidth={2.2} />
          </View>
        )}

        <View
          style={[
            styles.messageBubble,
            hasImageAttachment && styles.imageMessageBubble,
            !isUser &&
              (tables.length > 0 || candidates.length > 0 || loanCandidates.length > 0) &&
              styles.assistantWideBubble,
            isUser
              ? [styles.userBubble, { backgroundColor: colors.primary }]
              : [
                  styles.assistantBubble,
                  {
                    // Medium-dark tint in light mode so the white inner table
                    // / candidate cards stand out clearly against the bubble.
                    // Dark mode keeps its native surface variant.
                    backgroundColor:
                      !isDark &&
                      (tables.length > 0 || candidates.length > 0 || loanCandidates.length > 0)
                        ? "#eaeef3"
                        : colors.surfaceVariant,
                  },
                ],
          ]}
        >
          {/* Attachment preview (for user messages with images) */}
          {displayAttachment && displayAttachment.isImage && (
            <Image
              source={{ uri: displayAttachment.url }}
              style={[
                styles.messageImage,
                !message.message ? { marginBottom: 0 } : null,
              ]}
              resizeMode="cover"
            />
          )}

          {/* Non-image attachment */}
          {displayAttachment && !displayAttachment.isImage && (
            <View
              style={[
                styles.fileAttachment,
                {
                  backgroundColor: isUser
                    ? "rgba(255,255,255,0.2)"
                    : colors.surface,
                },
              ]}
            >
              <MaterialCommunityIcons
                name="file-document"
                size={20}
                color={isUser ? "#ffffff" : colors.primary}
              />
              <Text
                style={{
                  color: isUser ? "#ffffff" : colors.onSurface,
                  marginLeft: 8,
                  flex: 1,
                }}
                numberOfLines={1}
              >
                {displayAttachment.name}
              </Text>
            </View>
          )}

          {/* Message text — selectable so users can copy assistant replies. */}
          {messageBody ? (
            <Text
              selectable
              selectionColor={isUser ? "rgba(255,255,255,0.35)" : undefined}
              style={[
                styles.messageText,
                { color: isUser ? "#ffffff" : colors.onSurface },
              ]}
            >
              <BrandText>{messageBody}</BrandText>
            </Text>
          ) : null}
          {messageSource ? (
            <Text
              selectable
              style={[styles.messageSource, { color: colors.onSurfaceVariant }]}
            >
              {messageSource}
            </Text>
          ) : null}

          {/* Candidate summary card (merchant + amount), shown ABOVE the items
              table. The Preview & Save button is rendered separately AFTER the
              items list so users don't have to scroll up to find it. */}
          {candidates.length > 0 && (
            <View style={styles.candidatesContainer}>
              {(message as any)?.metadata?.transactions_saved_at && (
                <Text
                  style={{
                    color: colors.tertiary,
                    fontSize: 12,
                    marginBottom: 6,
                    fontWeight: "600",
                  }}
                >
                  ✓ Saved to transactions
                </Text>
              )}
              {candidates.map((candidate, index) => (
                <Surface
                  key={candidate.id || index}
                  style={[
                    styles.candidateCard,
                    { backgroundColor: colors.surface },
                  ]}
                  elevation={1}
                >
                  <View style={styles.candidateHeader}>
                    <MaterialCommunityIcons
                      name={
                        candidate.type === "income"
                          ? "arrow-down-circle"
                          : "arrow-up-circle"
                      }
                      size={24}
                      color={
                        candidate.type === "income"
                          ? colors.tertiary
                          : colors.error
                      }
                    />
                    <View style={styles.candidateInfo}>
                      <Text
                        variant="titleSmall"
                        style={{ color: colors.onSurface }}
                      >
                        {candidate.merchant_name || "Transaction"}
                      </Text>
                      <Text
                        variant="bodySmall"
                        style={{ color: colors.onSurfaceVariant }}
                      >
                        {candidate.date || selectedChatDate}
                        {candidate.category && ` • ${candidate.category}`}
                      </Text>
                    </View>
                    <Text
                      variant="titleMedium"
                      style={{
                        color:
                          candidate.type === "income"
                            ? colors.tertiary
                            : colors.error,
                        fontWeight: "600",
                      }}
                    >
                      {formatAmount(candidate.amount || 0)}
                    </Text>
                  </View>
                </Surface>
              ))}
            </View>
          )}

          {/* Inline structured tables (report / lookup / top-N) */}
          {!isUser && tables.length > 0 && (
            <View style={styles.tableContainer}>
              {tables.map((table, tIdx) => {
                const headers: string[] = Array.isArray(table.headers) ? table.headers : [];
                const rows: any[] = Array.isArray(table.rows) ? table.rows : [];
                const totalRows =
                  typeof table.total_rows === "number" ? table.total_rows : rows.length;
                // Collapse long tables to the first row; a "See more" toggle
                // reveals the rest so the Preview & Save button stays close.
                const TABLE_COLLAPSED_ROWS = 1;
                const tableKey = `${message.id}-${tIdx}`;
                const isTableExpanded = expandedTables.has(tableKey);
                const visibleRows = isTableExpanded
                  ? rows
                  : rows.slice(0, TABLE_COLLAPSED_ROWS);
                // Mobile widths squeeze 5+ columns into unreadable strips, so
                // stack each row as a card when the table is wide. Narrow
                // tables (≤3 columns) keep the compact grid layout.
                const useStacked = headers.length > 3;

                // Only money columns get the currency symbol: counts stay
                // plain, percentages get "%", days are plain numbers (QA AE-27).
                const formatCellValue = (value: any, header?: string, row?: any): string => {
                  if (value === null || value === undefined || value === "") return "—";
                  if (typeof value === "number") {
                    return formatTableNumber(value, header, row, formatAmount);
                  }
                  return String(value);
                };

                return (
                  <Surface
                    key={`tbl-${tIdx}`}
                    style={[styles.tableCard, { backgroundColor: colors.surface }]}
                    elevation={1}
                  >
                    {table.title ? (
                      <Text
                        selectable
                        variant="titleSmall"
                        style={{ color: colors.onSurface, marginBottom: 10 }}
                        numberOfLines={2}
                      >
                        {String(table.title)}
                      </Text>
                    ) : null}

                    {useStacked ? (
                      // Stacked: each row becomes a card; first column is the
                      // primary label, remaining columns render as label:value
                      // pairs underneath.
                      <View style={{ gap: 10 }}>
                        {visibleRows.map((row: any, rIdx: number) => {
                          const primaryHeader = headers[0];
                          const primaryValue = formatCellValue(row?.[primaryHeader], primaryHeader, row);
                          const restHeaders = headers.slice(1);
                          return (
                            <View
                              key={`stk-${rIdx}`}
                              style={[
                                styles.stackedRow,
                                { borderColor: colors.surfaceVariant },
                              ]}
                            >
                              <Text
                                selectable
                                style={[
                                  styles.stackedTitle,
                                  { color: colors.onSurface },
                                ]}
                                numberOfLines={2}
                              >
                                {primaryValue}
                              </Text>
                              <View style={styles.stackedKvList}>
                                {restHeaders.map((h, hIdx) => (
                                  <View
                                    key={`stk-${rIdx}-${hIdx}`}
                                    style={styles.stackedKvRow}
                                  >
                                    <Text
                                      style={[
                                        styles.stackedKvLabel,
                                        { color: colors.onSurfaceVariant },
                                      ]}
                                      numberOfLines={1}
                                    >
                                      {String(h)}
                                    </Text>
                                    <Text
                                      selectable
                                      style={[
                                        styles.stackedKvValue,
                                        { color: colors.onSurface },
                                      ]}
                                      numberOfLines={2}
                                    >
                                      {formatCellValue(row?.[h], h, row)}
                                    </Text>
                                  </View>
                                ))}
                              </View>
                            </View>
                          );
                        })}
                      </View>
                    ) : (
                      <>
                        {/* Header row */}
                        {headers.length > 0 ? (
                          <View
                            style={[
                              styles.tableRow,
                              styles.tableHeaderRow,
                              { borderBottomColor: colors.surfaceVariant },
                            ]}
                          >
                            {headers.map((h, hIdx) => (
                              <Text
                                key={`h-${hIdx}`}
                                style={[
                                  styles.tableCell,
                                  styles.tableHeaderCell,
                                  { color: colors.onSurfaceVariant },
                                ]}
                                numberOfLines={1}
                              >
                                {String(h)}
                              </Text>
                            ))}
                          </View>
                        ) : null}

                        {/* Body rows */}
                        {visibleRows.map((row: any, rIdx: number) => (
                          <View
                            key={`r-${rIdx}`}
                            style={[
                              styles.tableRow,
                              rIdx < visibleRows.length - 1 && {
                                borderBottomColor: colors.surfaceVariant,
                                borderBottomWidth: StyleSheet.hairlineWidth,
                              },
                            ]}
                          >
                            {headers.map((h, hIdx) => (
                              <Text
                                key={`c-${rIdx}-${hIdx}`}
                                selectable
                                style={[
                                  styles.tableCell,
                                  { color: colors.onSurface },
                                ]}
                                numberOfLines={2}
                              >
                                {formatCellValue(row?.[h], h, row)}
                              </Text>
                            ))}
                          </View>
                        ))}
                      </>
                    )}

                    {rows.length > TABLE_COLLAPSED_ROWS ? (
                      <Button
                        mode="text"
                        compact
                        onPress={() => toggleTableExpanded(tableKey)}
                        style={{ alignSelf: "flex-start", marginTop: 4 }}
                        labelStyle={{ fontSize: 12 }}
                      >
                        {isTableExpanded
                          ? "See less"
                          : `See ${rows.length - TABLE_COLLAPSED_ROWS} more`}
                      </Button>
                    ) : null}

                    {isTableExpanded && totalRows > rows.length ? (
                      <Text
                        variant="bodySmall"
                        style={{ color: colors.onSurfaceVariant, marginTop: 6 }}
                      >
                        Showing {rows.length} of {totalRows} rows
                      </Text>
                    ) : null}
                  </Surface>
                );
              })}

              {toolSummary ? (
                <Button
                  mode="outlined"
                  compact
                  icon="format-list-bulleted"
                  onPress={() => handleViewTransactions(toolSummary)}
                  style={styles.viewTransactionsButton}
                >
                  View Transactions
                </Button>
              ) : null}
            </View>
          )}

          {/* "Record on loan" cards — money moving on an existing loan
              ("Jake paid me back 500") goes on that loan, not in as income
              (QA AE-09, contract C8). */}
          {loanCandidates.length > 0 && (
            <LoanEntryCards
              messageId={message.id}
              metadata={message.metadata}
              candidates={loanCandidates}
              accounts={(paymentMethodsData as Account[] | undefined) ?? []}
              local={loanEntryMemory[String(message.id)]}
              onRemember={rememberLoanEntry}
            />
          )}

          {/* Preview & Save buttons — rendered at the END so they always sit
              below the items table and don't require scrolling back up. */}
          {candidates.length > 0 &&
            !(message as any)?.metadata?.transactions_saved_at && (
              <View style={styles.candidateActions}>
                {/* Multiple candidates from one message merge into a single
                    transaction with one line item each, so a single button
                    saves them all — never just the first. */}
                <Button
                  mode="contained"
                  compact
                  onPress={() => {
                    if (isOpeningTransactionModal) {
                      return;
                    }
                    lockPreviewTap();

                    const receiptUri = getCandidateReceiptUri(message.id);
                    const params =
                      candidates.length > 1
                        ? prepareMergedTransactionParams(
                            candidates,
                            receiptUri,
                            message.id,
                          )
                        : prepareTransactionParams(
                            candidates[0],
                            receiptUri,
                            message.id,
                          );

                    router.push({
                      pathname: "/transaction-modal",
                      params,
                    });
                  }}
                  style={styles.previewButton}
                  disabled={isOpeningTransactionModal}
                >
                  {isOpeningTransactionModal
                    ? "Opening..."
                    : candidates.length > 1
                    ? `Preview & Save all (${candidates.length} items)`
                    : "Preview & Save"}
                </Button>
              </View>
            )}

          {/* Upgrade CTA — stands in for the reply a free / out-of-allowance
              user cannot get, so the path to Premium is one tap away. */}
          {!isUser && message.metadata?.upgrade_required && (
            <View style={styles.candidateActions}>
              <Button
                mode="contained"
                compact
                icon={({ size }) => <Crown size={size} color="#ffffff" />}
                onPress={() => router.push("/billing")}
                style={styles.previewButton}
              >
                Upgrade to Premium
              </Button>
            </View>
          )}

        </View>

        {/* User avatar — prefer the saved profile picture, fall back to the
            generic account glyph if not set or fails to load. */}
        {isUser && (
          <View
            style={[
              styles.avatar,
              { backgroundColor: colors.secondaryContainer, overflow: "hidden" },
            ]}
          >
            {profilePictureUri ? (
              <Image
                source={{ uri: profilePictureUri }}
                style={styles.userAvatarImage}
                resizeMode="cover"
              />
            ) : (
              <MaterialCommunityIcons
                name="account"
                size={20}
                color={colors.secondary}
              />
            )}
          </View>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={["top"]}
    >
      <BrandStrip />
      <AssistantHeader
        dateLabel={selectedChatDateLabel}
        isToday={isTodayChatDate}
        loading={isFetchingHistory && !isLoadingHistory}
        onPickDate={handleOpenChatDatePicker}
        onToday={handleResetChatDateToToday}
      />

      {/* Messages */}
      {/* No keyboardVerticalOffset: the screen has no header, so this view's
          frame already gives its true distance from the keyboard. Android too:
          its "pan" mode only lifts the window until the cursor line shows, which
          left the rest of the composer (and the send / mic button) under the keyboard. */}
      <KeyboardAvoidingView style={styles.flex} behavior="padding">
        {isLoadingHistory ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : (
          <FlatList
            ref={flatListRef}
            data={threadMessages}
            keyExtractor={(item) => String(item.id)}
            renderItem={renderMessage}
            contentContainerStyle={[
              styles.messagesList,
              threadMessages.length === 0 && styles.messagesListEmpty,
            ]}
            ListEmptyComponent={
              <AssistantStart
                suggestions={suggestions}
                onScanReceipt={handleScanReceipt}
                onSuggestion={handleSuggestion}
              />
            }
            showsVerticalScrollIndicator={false}
            onContentSizeChange={scrollToBottom}
          />
        )}

        {/* Typing indicator */}
        {isSending && (
          <View style={styles.typingContainer}>
            <View
              style={[
                styles.avatar,
                { backgroundColor: colors.primaryContainer },
              ]}
            >
              <Sparkles size={16} color={colors.primary} strokeWidth={2.2} />
            </View>
            <View
              style={[
                styles.typingBubble,
                { backgroundColor: colors.surfaceVariant },
              ]}
            >
              <ActivityIndicator size="small" color={colors.primary} />
              <Text
                key={sendStatusIndex}
                accessibilityLiveRegion="polite"
                style={{ color: colors.onSurfaceVariant, marginLeft: 8 }}
              >
                {(sendingHasFile
                  ? FILE_SEND_STATUSES
                  : TEXT_SEND_STATUSES)[sendStatusIndex]}
              </Text>
            </View>
          </View>
        )}

        {/* Selected file preview */}
        {selectedFile && (
          <View
            style={[
              styles.filePreview,
              { backgroundColor: colors.surfaceVariant },
            ]}
          >
            {selectedFile.type.startsWith("image/") ? (
              <Image
                source={{ uri: selectedFile.uri }}
                style={styles.filePreviewImage}
              />
            ) : (
              <MaterialCommunityIcons
                name="file-document"
                size={24}
                color={colors.primary}
              />
            )}
            <Text
              style={{ flex: 1, color: colors.onSurface, marginLeft: 8 }}
              numberOfLines={1}
            >
              {selectedFile.name}
            </Text>
            <IconButton
              icon="close"
              size={18}
              onPress={() => setSelectedFile(null)}
            />
          </View>
        )}

        {/* Input area */}
        {/*
          No manual keyboard offset here. We used to add paddingBottom on
          Android for the part of the keyboard we guessed the system had not
          absorbed, inferred from how much the root view shrank. Under Expo 54
          edge-to-edge the root view does not shrink at all, so that guess was
          always "the system did nothing" and we lifted the composer by the full
          keyboard height on top of the inset the platform had already applied —
          the large empty band between the composer and the keyboard.
        */}
        <Surface
          style={[styles.inputContainer, { backgroundColor: colors.surface }]}
          elevation={2}
        >
          <View style={styles.inputRow}>
            {/* WhatsApp-style pill: input + paperclip + camera */}
            <View
              style={[
                styles.inputPill,
                { backgroundColor: colors.surfaceVariant },
              ]}
            >
              <RNTextInput
                ref={inputRef}
                style={[styles.pillTextInput, { color: colors.onSurface }]}
                placeholder={`Ask ${ASSISTANT_NAME} anything…`}
                placeholderTextColor={colors.onSurfaceVariant}
                keyboardAppearance={isDark ? "dark" : "light"}
                value={inputText}
                onChangeText={setInputText}
                // Voice writes the box until it stops; focused, every word would
                // close and reopen the keyboard (SafeTextInput remounts on writes).
                editable={!isRecording && !isTranscribing}
                multiline
                maxLength={2000}
              />

              <TouchableOpacity
                onPress={handlePickImage}
                style={styles.pillIconButton}
                accessibilityRole="button"
                accessibilityLabel="Attach a photo or file"
              >
                <Paperclip size={20} color={colors.onSurfaceVariant} strokeWidth={2} />
              </TouchableOpacity>
              <TouchableOpacity
                onPress={handleTakePhoto}
                style={styles.pillIconButton}
                accessibilityRole="button"
                accessibilityLabel="Scan a receipt with the camera"
              >
                <ScanLine size={20} color={colors.onSurfaceVariant} strokeWidth={2} />
              </TouchableOpacity>
            </View>

            {/* Mic while the box is empty, send once there is something to send */}
            {(() => {
              const showMic = isRecording || isTranscribing || (!inputText.trim() && !selectedFile);
              const busy = showMic ? isTranscribing : isSending;
              return (
                <TouchableOpacity
                  onPress={showMic ? toggleRecording : () => handleSend()}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={
                    showMic ? (isRecording ? "Stop voice input" : "Speak your message") : "Send"
                  }
                  style={[
                    styles.sendButton,
                    {
                      backgroundColor: isRecording ? colors.error : colors.primary,
                      opacity: busy ? 0.6 : 1,
                    },
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color="#ffffff" />
                  ) : !showMic ? (
                    <SendHorizontal size={21} color="#ffffff" strokeWidth={2.3} />
                  ) : isRecording ? (
                    <Square size={16} color="#ffffff" fill="#ffffff" />
                  ) : (
                    <Mic size={22} color="#ffffff" strokeWidth={2.2} />
                  )}
                </TouchableOpacity>
              );
            })()}
          </View>

          {/* Recording indicator */}
          {(isRecording || isTranscribing) && (
            <View
              style={[
                styles.recordingIndicator,
                { backgroundColor: `${colors.error}10` },
              ]}
            >
              <MaterialCommunityIcons
                name={isTranscribing ? "loading" : "microphone"}
                size={16}
                color={colors.error}
              />
              <Text
                style={{ color: colors.error, marginLeft: 8, fontSize: 12 }}
              >
                {isTranscribing
                  ? isRecording
                    ? "Finishing voice input..."
                    : "Starting voice input..."
                  : "Listening... Tap stop when done"}
              </Text>
            </View>
          )}
        </Surface>
      </KeyboardAvoidingView>

      <ThemedDatePicker
        visible={showChatDatePicker}
        value={new Date(`${selectedChatDate}T00:00:00`)}
        title="Select chat date"
        maxDate={new Date()}
        onCancel={() => setShowChatDatePicker(false)}
        onConfirm={handleChatDateConfirm}
      />

      <CameraCaptureModal
        visible={cameraMode !== null}
        allowGallery
        onClose={() => setCameraMode(null)}
        onPhoto={handleCameraPhoto}
      />

      {/* Preview Modal */}
      <Portal>
        <DialogModal
          visible={previewVisible}
          onDismiss={() => setPreviewVisible(false)}
          contentContainerStyle={[
            styles.modal,
            { backgroundColor: colors.surface },
          ]}
        >
          {previewCandidate && (
            <View>
              <Text
                variant="titleLarge"
                style={{ color: colors.onSurface, marginBottom: 16 }}
              >
                Transaction Preview
              </Text>

              <View style={styles.previewRow}>
                <Text style={{ color: colors.onSurfaceVariant }}>Type</Text>
                <Text style={{ color: colors.onSurface, fontWeight: "500" }}>
                  {previewCandidate.type?.charAt(0).toUpperCase() +
                    (previewCandidate.type?.slice(1) || "")}
                </Text>
              </View>
              <Divider style={{ marginVertical: 8 }} />

              <View style={styles.previewRow}>
                <Text style={{ color: colors.onSurfaceVariant }}>Merchant</Text>
                <Text style={{ color: colors.onSurface, fontWeight: "500" }}>
                  {previewCandidate.merchant_name || "-"}
                </Text>
              </View>
              <Divider style={{ marginVertical: 8 }} />

              <View style={styles.previewRow}>
                <Text style={{ color: colors.onSurfaceVariant }}>Amount</Text>
                <Text
                  style={{
                    color:
                      previewCandidate.type === "income"
                        ? colors.tertiary
                        : colors.error,
                    fontWeight: "600",
                    fontSize: 18,
                  }}
                >
                  {formatAmount(previewCandidate.amount || 0)}
                </Text>
              </View>
              <Divider style={{ marginVertical: 8 }} />

              <View style={styles.previewRow}>
                <Text style={{ color: colors.onSurfaceVariant }}>Date</Text>
                <Text style={{ color: colors.onSurface, fontWeight: "500" }}>
                  {previewCandidate.date || selectedChatDate}
                </Text>
              </View>
              <Divider style={{ marginVertical: 8 }} />

              <View style={styles.previewRow}>
                <Text style={{ color: colors.onSurfaceVariant }}>Category</Text>
                <Text style={{ color: colors.onSurface, fontWeight: "500" }}>
                  {previewCandidate.category || "-"}
                </Text>
              </View>

              {previewCandidate.notes && (
                <>
                  <Divider style={{ marginVertical: 8 }} />
                  <View style={styles.previewRow}>
                    <Text style={{ color: colors.onSurfaceVariant }}>
                      Notes
                    </Text>
                    <Text
                      style={{
                        color: colors.onSurface,
                        fontWeight: "500",
                        flex: 1,
                        textAlign: "right",
                      }}
                    >
                      {previewCandidate.notes}
                    </Text>
                  </View>
                </>
              )}

              <View style={styles.modalButtons}>
                <Button
                  mode="outlined"
                  onPress={() => setPreviewVisible(false)}
                  style={{ flex: 1, marginRight: 8 }}
                >
                  Cancel
                </Button>
                <Button
                  mode="contained"
                  onPress={() => {
                    if (isOpeningTransactionModal) {
                      return;
                    }
                    lockPreviewTap();
                    setPreviewVisible(false);
                    if (previewCandidate) {
                      // Prefer the explicitly captured one for this preview.
                      // Else compute from the source message (so we get the right turn's image).
                      // Fall back to the global last only as a last resort.
                      let receiptUri = previewReceiptUrl;
                      if (!receiptUri && previewSourceMessageId != null) {
                        receiptUri = getCandidateReceiptUri(previewSourceMessageId);
                      }
                      if (!receiptUri) {
                        receiptUri = lastUploadedFileUri;
                      }
                      const params = prepareTransactionParams(
                        previewCandidate,
                        receiptUri,
                        previewSourceMessageId,
                      );
                      router.push({
                        pathname: "/transaction-modal",
                        params,
                      });
                    }
                  }}
                  style={{ flex: 1 }}
                  disabled={isOpeningTransactionModal}
                >
                  {isOpeningTransactionModal ? "Opening..." : "Edit & Save"}
                </Button>
              </View>
            </View>
          )}
        </DialogModal>
      </Portal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: 16,
    borderBottomWidth: 1,
  },
  headerContent: {
    flexDirection: "row",
    alignItems: "center",
  },
  headerIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: "center",
    alignItems: "center",
    marginRight: 12,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  messagesList: {
    padding: 16,
    paddingBottom: 8,
  },
  messagesListEmpty: {
    flexGrow: 1,
    padding: 0,
  },
  messageContainer: {
    flexDirection: "row",
    marginBottom: 16,
    alignItems: "flex-end",
  },
  userMessageContainer: {
    justifyContent: "flex-end",
  },
  assistantMessageContainer: {
    justifyContent: "flex-start",
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: "center",
    alignItems: "center",
  },
  messageBubble: {
    maxWidth: "75%",
    borderRadius: 16,
    padding: 12,
  },
  /* Wider bubble for assistant replies that carry tables / candidates so
     the structured cards have room to breathe on mobile screens. */
  assistantWideBubble: {
    maxWidth: "88%",
  },
  imageMessageBubble: {
    minWidth: 220,
    padding: 8,
  },
  userBubble: {
    marginRight: 8,
    borderBottomRightRadius: 4,
  },
  assistantBubble: {
    marginLeft: 8,
    borderBottomLeftRadius: 4,
  },
  messageText: {
    fontSize: 15,
    lineHeight: 22,
  },
  messageImage: {
    width: "100%",
    height: 170,
    borderRadius: 8,
    marginBottom: 8,
  },
  fileAttachment: {
    flexDirection: "row",
    alignItems: "center",
    padding: 8,
    borderRadius: 8,
    marginBottom: 8,
  },
  candidatesContainer: {
    marginTop: 12,
    gap: 8,
  },
  candidateCard: {
    borderRadius: 12,
    padding: 12,
  },
  candidateHeader: {
    flexDirection: "row",
    alignItems: "center",
  },
  candidateInfo: {
    flex: 1,
    marginLeft: 12,
  },
  candidateActions: {
    marginTop: 12,
    gap: 8,
  },
  previewButton: {
    marginTop: 4,
  },
  tableContainer: {
    marginTop: 12,
    gap: 10,
  },
  tableCard: {
    borderRadius: 12,
    padding: 12,
  },
  tableRow: {
    flexDirection: "row",
    paddingVertical: 6,
    gap: 6,
  },
  tableHeaderRow: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingBottom: 8,
    marginBottom: 4,
  },
  tableCell: {
    flex: 1,
    fontSize: 12.5,
  },
  tableHeaderCell: {
    fontSize: 11.5,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  stackedRow: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
  },
  stackedTitle: {
    fontSize: 13.5,
    fontWeight: "700",
    marginBottom: 6,
  },
  stackedKvList: {
    gap: 5,
  },
  stackedKvRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
  },
  stackedKvLabel: {
    fontSize: 12,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.3,
    flexShrink: 1,
  },
  stackedKvValue: {
    fontSize: 13.5,
    textAlign: "right",
    flexShrink: 1,
    maxWidth: "70%",
  },
  userAvatarImage: {
    width: "100%",
    height: "100%",
  },
  viewTransactionsButton: {
    alignSelf: "flex-start",
    marginTop: 4,
  },
  typingContainer: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  typingBubble: {
    flexDirection: "row",
    alignItems: "center",
    marginLeft: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
  },
  filePreview: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 8,
    borderRadius: 8,
  },
  filePreviewImage: {
    width: 40,
    height: 40,
    borderRadius: 4,
  },
  inputContainer: {
    padding: 8,
    paddingBottom: Platform.OS === "ios" ? 8 : 8,
  },
  messageSource: {
    fontSize: 11,
    marginTop: 6,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  inputPill: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 18,
    paddingRight: 6,
    minHeight: 52,
  },
  pillIconButton: {
    width: 36,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  pillTextInput: {
    flex: 1,
    maxHeight: 100,
    paddingHorizontal: 8,
    // The emoji button used to provide the left inset; without it the text
    // would start 12px from the pill edge and read as cramped.
    paddingLeft: 16,
    paddingVertical: 10,
    fontSize: 15,
    backgroundColor: "transparent",
  },
  sendButtonWrapper: {
    justifyContent: "center",
  },
  sendButton: {
    width: 52,
    height: 52,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  attachButtons: {
    flexDirection: "row",
  },
  textInput: {
    flex: 1,
    maxHeight: 100,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 15,
    marginHorizontal: 4,
  },
  recordingIndicator: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    padding: 8,
    marginTop: 8,
    borderRadius: 8,
  },
  modal: {
    margin: 20,
    padding: 20,
    borderRadius: 16,
  },
  previewRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 4,
  },
  modalButtons: {
    flexDirection: "row",
    marginTop: 24,
  },
});
