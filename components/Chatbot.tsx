"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import Image from "next/image";
import {
  MessageCircle,
  X,
  Send,
  Loader2,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Globe,
} from "lucide-react";
import toast from "react-hot-toast";
import ReactMarkdown from "react-markdown";
import { useSession } from "next-auth/react";
import {
  MARGOT_ACCENT,
  MARGOT_AVATAR_ORB_PATH,
  MARGOT_DISPLAY_NAME,
  MARGOT_ROLE_LABEL,
  MARGOT_WELCOME,
} from "@/lib/margot-surface";
import { apiErrorMessage } from "@/lib/api-error-message";
import {
  FAB_DRAG_THRESHOLD,
  FAB_PANEL_GAP,
  FAB_SIZE,
  FAB_STORAGE_KEY,
  clampFabPosition,
  parseFabPosition,
  type FabPosition,
} from "@/components/chatbot-position";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: Date;
}

interface Language {
  code: string;
  label: string;
  flag: string;
}

const LANGUAGES: Language[] = [
  { code: "en-AU", label: "English (AU)", flag: "AU" },
  { code: "en-US", label: "English (US)", flag: "US" },
  { code: "zh-CN", label: "中文", flag: "CN" },
  { code: "vi-VN", label: "Tiếng Việt", flag: "VN" },
  { code: "ar-SA", label: "العربية", flag: "SA" },
  { code: "es-ES", label: "Español", flag: "ES" },
  { code: "hi-IN", label: "हिन्दी", flag: "IN" },
  { code: "pt-BR", label: "Português", flag: "BR" },
];

const SUGGESTED_QUESTIONS = [
  "How do I create a new inspection report?",
  "What is the difference between Scope of Works and Cost Estimation?",
  "How do I upload a PDF inspection report?",
  "What standards does RestoreAssist use for compliance?",
  "How do I configure equipment pricing?",
  "Can you explain the 8-step workflow?",
  "How do I generate a Scope of Works document?",
  "What is the NIR system and how does it work?",
];

// Minimal Web Speech API type declarations (not in TS stdlib by default)
declare global {
  interface Window {
    SpeechRecognition: new () => SpeechRecognitionInstance;
    webkitSpeechRecognition: new () => SpeechRecognitionInstance;
  }
}

interface SpeechRecognitionInstance extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  onstart: ((ev: Event) => void) | null;
  onend: ((ev: Event) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEvent) => void) | null;
  onresult: ((ev: SpeechRecognitionEvent) => void) | null;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
}

interface SpeechRecognitionEvent extends Event {
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionResultList {
  [index: number]: SpeechRecognitionResult;
  length: number;
}

interface SpeechRecognitionResult {
  [index: number]: SpeechRecognitionAlternative;
  isFinal: boolean;
}

interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

function MargotAvatarBubble({ size = 56 }: { size?: number }) {
  return (
    <Image
      src={MARGOT_AVATAR_ORB_PATH}
      alt={`${MARGOT_DISPLAY_NAME} avatar`}
      width={size}
      height={size}
      className="aspect-square rounded-full object-cover object-center ring-2 ring-white/30"
      style={{ width: size, height: size, minWidth: size, minHeight: size }}
      priority
    />
  );
}

function buildWelcomeMessage(userName: string): string {
  return `Hello ${userName}! ${MARGOT_WELCOME}`;
}

export default function Chatbot() {
  const { data: session, status: sessionStatus } = useSession();
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [_isLoadingHistory, setIsLoadingHistory] = useState(true);

  // Voice state
  const [isListening, setIsListening] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);

  // Language state
  const [selectedLanguage, setSelectedLanguage] = useState<Language>(
    LANGUAGES[0],
  );
  const [showLanguageMenu, setShowLanguageMenu] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const languageMenuRef = useRef<HTMLDivElement>(null);

  // Button position. null = the default, lifted clear of the bottom bars; once
  // the user drags the button the chosen spot is kept in this browser.
  const [fabPos, setFabPos] = useState<FabPosition | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startRight: number;
    startBottom: number;
    moved: boolean;
    last: FabPosition | null;
  } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    try {
      const saved = parseFabPosition(window.localStorage.getItem(FAB_STORAGE_KEY));
      if (saved) {
        setFabPos(
          clampFabPosition(saved, {
            width: window.innerWidth,
            height: window.innerHeight,
          }),
        );
      }
    } catch {
      // storage unavailable: keep the default position
    }
  }, []);

  const onFabPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startRight: window.innerWidth - rect.right,
      startBottom: window.innerHeight - rect.bottom,
      moved: false,
      last: null,
    };
  };

  const onFabPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < FAB_DRAG_THRESHOLD) return;
    if (!drag.moved) {
      drag.moved = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    const next = clampFabPosition(
      { right: drag.startRight - dx, bottom: drag.startBottom - dy },
      { width: window.innerWidth, height: window.innerHeight },
    );
    drag.last = next;
    setFabPos(next);
  };

  const onFabPointerEnd = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (!drag.moved) return;
    // The press that ended a drag must not also open or close the chat.
    suppressClickRef.current = true;
    try {
      if (drag.last) {
        window.localStorage.setItem(FAB_STORAGE_KEY, JSON.stringify(drag.last));
      }
    } catch {
      // storage unavailable: the position holds for this visit only
    }
  };

  const onFabClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setIsOpen((open) => !open);
  };

  const _userName = session?.user?.name || "there";

  // Close language menu on outside click
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        languageMenuRef.current &&
        !languageMenuRef.current.contains(e.target as Node)
      ) {
        setShowLanguageMenu(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Cancel speech on unmount / close
  useEffect(() => {
    return () => {
      if (typeof window !== "undefined") {
        window.speechSynthesis?.cancel();
      }
      recognitionRef.current?.stop();
    };
  }, []);

  // Load chat history from database once NextAuth reports authenticated —
  // avoids noisy 401s during the loading → authenticated race on mount.
  useEffect(() => {
    if (sessionStatus !== "authenticated") {
      if (sessionStatus === "unauthenticated") {
        setIsLoadingHistory(false);
      }
      return;
    }

    const loadChatHistory = async () => {
      try {
        setIsLoadingHistory(true);
        const response = await fetch("/api/chatbot", {
          credentials: "include",
        });
        // Soft-handle 401 (session race / expired cookie) — keep welcome UI.
        if (response.status === 401) return;
        if (response.ok) {
          const data = await response.json();
          if (data.messages && data.messages.length > 0) {
            const formattedMessages = data.messages.map((msg: any) => ({
              ...msg,
              timestamp: new Date(msg.timestamp),
            }));
            setMessages(formattedMessages);
          } else {
            const welcomeName = session?.user?.name || "there";
            setMessages([
              {
                id: "welcome",
                role: "assistant",
                content: buildWelcomeMessage(welcomeName),
                timestamp: new Date(),
              },
            ]);
          }
        }
      } catch {
        const welcomeName = session?.user?.name || "there";
        setMessages([
          {
            id: "welcome",
            role: "assistant",
            content: buildWelcomeMessage(welcomeName),
            timestamp: new Date(),
          },
        ]);
      } finally {
        setIsLoadingHistory(false);
      }
    };

    loadChatHistory();
  }, [sessionStatus, session?.user?.name]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  useEffect(() => {
    if (isOpen && inputRef.current) {
      inputRef.current.focus();
    }
  }, [isOpen]);

  // Text-to-speech: strip markdown and speak
  const speak = useCallback(
    (text: string) => {
      if (!voiceEnabled || typeof window === "undefined") return;
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
      const plainText = text
        .replace(/#{1,6}\s/g, "")
        .replace(/\*\*(.*?)\*\*/g, "$1")
        .replace(/\*(.*?)\*/g, "$1")
        .replace(/`{1,3}[^`]*`{1,3}/g, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/^[-*+]\s/gm, "")
        .trim();
      if (!plainText) return;
      const utterance = new SpeechSynthesisUtterance(plainText);
      utterance.lang = selectedLanguage.code;
      utterance.rate = 0.95;
      utterance.pitch = 1.0;
      utterance.onstart = () => setIsSpeaking(true);
      utterance.onend = () => setIsSpeaking(false);
      utterance.onerror = () => setIsSpeaking(false);
      window.speechSynthesis.speak(utterance);
    },
    [voiceEnabled, selectedLanguage.code],
  );

  const stopSpeaking = () => {
    if (typeof window !== "undefined") {
      window.speechSynthesis.cancel();
    }
    setIsSpeaking(false);
  };

  // Speech-to-text
  const startListening = useCallback(() => {
    if (typeof window === "undefined") return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      toast.error(
        "Speech recognition is not supported in this browser. Try Chrome.",
      );
      return;
    }
    if (recognitionRef.current) {
      recognitionRef.current.stop();
    }
    const recognition = new SR();
    recognition.lang = selectedLanguage.code;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => setIsListening(true);

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      const result = event.results[0];
      const transcript = result[0].transcript;
      setInput(transcript);
      // Auto-submit on final result
      if (result.isFinal && transcript.trim()) {
        setIsListening(false);
        recognitionRef.current = null;
        // Small delay so input state settles
        setTimeout(() => {
          setInput((prev) => {
            if (prev.trim()) {
              sendMessage(prev.trim());
              return "";
            }
            return prev;
          });
        }, 100);
      }
    };

    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (event.error !== "aborted" && event.error !== "no-speech") {
        toast.error(`Voice error: ${apiErrorMessage(event.error)}`);
      }
      setIsListening(false);
    };

    recognition.onend = () => setIsListening(false);

    recognitionRef.current = recognition;
    recognition.start();
  }, [selectedLanguage.code]); // eslint-disable-line react-hooks/exhaustive-deps

  const stopListening = () => {
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    setIsListening(false);
  };

  const toggleListening = () => {
    if (isListening) {
      stopListening();
    } else {
      startListening();
    }
  };

  const sendMessage = async (content: string) => {
    if (!content.trim() || isLoading) return;

    const userMessage: Message = {
      id: Date.now().toString(),
      role: "user",
      content: content.trim(),
      timestamp: new Date(),
    };

    setMessages((prev) => [...prev, userMessage]);
    setIsLoading(true);

    try {
      const response = await fetch("/api/chatbot", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [...messages, userMessage].map((msg) => ({
            role: msg.role,
            content: msg.content,
          })),
        }),
      });
      if (response.status === 401) {
        toast.error("Session expired. Please sign in again.");
        return;
      }

      if (response.status === 402) {
        // RA-8908: trying again will not help, so the reply itself says what to do.
        const refusal =
          apiErrorMessage(await response.json().catch(() => null)) ??
          "Failed to get response";
        toast.error(refusal);
        setMessages((prev) => [
          ...prev,
          {
            id: (Date.now() + 1).toString(),
            role: "assistant",
            content: refusal,
            timestamp: new Date(),
          },
        ]);
        return;
      }

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error?.error?.message || error?.message || "Failed to get response");
      }

      const data = await response.json();
      const assistantMessage: Message = {
        id: (Date.now() + 1).toString(),
        role: "assistant",
        content: data.response,
        timestamp: new Date(),
      };

      setMessages((prev) => [...prev, assistantMessage]);
      speak(data.response);
    } catch (error: any) {
      toast.error(error.message || "Failed to send message");
      const errorMessage: Message = {
        id: (Date.now() + 1).toString(),
        role: "assistant",
        content:
          "I apologize, but I'm having trouble processing your request right now. Please try again later.",
        timestamp: new Date(),
      };
      setMessages((prev) => [...prev, errorMessage]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSend = async () => {
    if (!input.trim() || isLoading) return;
    const text = input.trim();
    setInput("");
    await sendMessage(text);
  };

  const handleKeyPress = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleSuggestedQuestion = async (question: string) => {
    await sendMessage(question);
  };

  const showSuggestedQuestions =
    messages.length === 0 ||
    (messages.length === 1 && messages[0].id === "welcome");

  const currentLang = selectedLanguage;

  return (
    <>
      {/* Chat Button */}
      <button
        onClick={onFabClick}
        onPointerDown={onFabPointerDown}
        onPointerMove={onFabPointerMove}
        onPointerUp={onFabPointerEnd}
        onPointerCancel={onFabPointerEnd}
        data-margot-button=""
        className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] right-4 md:right-6 w-16 h-16 rounded-full shadow-lg hover:shadow-xl hover:scale-110 transition-[box-shadow,transform] duration-300 flex items-center justify-center z-[100] group p-1 touch-none"
        style={{
          position: "fixed",
          boxShadow: isOpen ? undefined : `0 8px 28px ${MARGOT_ACCENT}66`,
          // A dragged position replaces the default offsets.
          ...(fabPos ? { right: fabPos.right, bottom: fabPos.bottom } : {}),
        }}
        aria-label={isOpen ? "Close chat" : `Open ${MARGOT_DISPLAY_NAME}`}
      >
        {isOpen ? (
          <span
            className="flex h-14 w-14 items-center justify-center rounded-full text-white"
            style={{ background: MARGOT_ACCENT }}
          >
            <X size={24} />
          </span>
        ) : (
          <span className="relative flex h-14 w-14 items-center justify-center">
            <MargotAvatarBubble size={56} />
            <span
              className="absolute -right-0.5 -bottom-0.5 flex h-5 w-5 items-center justify-center rounded-full text-white ring-2 ring-white"
              style={{ background: MARGOT_ACCENT }}
              aria-hidden
            >
              <MessageCircle size={11} />
            </span>
          </span>
        )}
        {!isOpen && (
          <span className="absolute -top-1 -right-1 w-4 h-4 bg-rose-500 rounded-full animate-pulse" />
        )}
      </button>

      {/* Chat Window */}
      {isOpen && (
        <div
          data-margot-window=""
          className="fixed bottom-[calc(9.5rem+env(safe-area-inset-bottom,0px))] right-4 md:right-6 w-96 max-w-[calc(100vw-2rem)] h-[600px] max-h-[calc(100dvh-11rem)] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-2xl flex flex-col z-[100] animate-fade-in"
          style={{
            position: "fixed",
            // Sits just above the button, wherever the button has been moved.
            ...(fabPos
              ? {
                  right: fabPos.right,
                  bottom: fabPos.bottom + FAB_SIZE + FAB_PANEL_GAP,
                  maxHeight: `calc(100dvh - ${fabPos.bottom + FAB_SIZE + FAB_PANEL_GAP + 16}px)`,
                }
              : {}),
          }}
        >
          {/* Header */}
          <div className="flex items-center justify-between p-4 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 rounded-t-lg">
            <div className="flex items-center gap-3">
              <div
                className="w-10 h-10 rounded-full overflow-hidden flex items-center justify-center shrink-0"
                style={{ border: `2px solid ${MARGOT_ACCENT}44` }}
              >
                <MargotAvatarBubble size={40} />
              </div>
              <div>
                <h3 className="font-semibold text-slate-900 dark:text-white">
                  {MARGOT_DISPLAY_NAME}
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  {MARGOT_ROLE_LABEL}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1">
              {/* Language selector */}
              <div className="relative" ref={languageMenuRef}>
                <button
                  onClick={() => setShowLanguageMenu((v) => !v)}
                  className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-700 rounded transition-colors flex items-center gap-1"
                  title="Select language"
                  aria-label="Select language"
                >
                  <span className="text-sm">{currentLang.flag}</span>
                  <Globe
                    size={14}
                    className="text-slate-600 dark:text-slate-400"
                  />
                </button>
                {showLanguageMenu && (
                  <div className="absolute right-0 top-8 w-44 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-xl z-10 overflow-hidden">
                    {LANGUAGES.map((lang) => (
                      <button
                        key={lang.code}
                        onClick={() => {
                          setSelectedLanguage(lang);
                          setShowLanguageMenu(false);
                          stopSpeaking();
                          stopListening();
                        }}
                        className={`w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors ${
                          selectedLanguage.code === lang.code
                            ? "bg-brand-harbour-50 dark:bg-brand-harbour-900/20 text-brand-harbour-600 dark:text-brand-harbour-400 font-medium"
                            : "text-slate-700 dark:text-slate-300"
                        }`}
                      >
                        <span>{lang.flag}</span>
                        <span>{lang.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* TTS toggle */}
              <button
                onClick={() => {
                  if (voiceEnabled) {
                    stopSpeaking();
                    setVoiceEnabled(false);
                  } else {
                    setVoiceEnabled(true);
                  }
                }}
                className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-700 rounded transition-colors"
                title={
                  voiceEnabled ? "Mute responses" : "Speak responses aloud"
                }
                aria-label={
                  voiceEnabled
                    ? "Disable voice responses"
                    : "Enable voice responses"
                }
              >
                {voiceEnabled ? (
                  isSpeaking ? (
                    <Volume2
                      size={16}
                      className="text-brand-harbour-500 animate-pulse"
                    />
                  ) : (
                    <Volume2 size={16} className="text-brand-harbour-500" />
                  )
                ) : (
                  <VolumeX
                    size={16}
                    className="text-slate-400 dark:text-slate-500"
                  />
                )}
              </button>

              {/* Close */}
              <button
                onClick={() => {
                  setIsOpen(false);
                  stopSpeaking();
                  stopListening();
                }}
                className="p-1 hover:bg-slate-100 dark:hover:bg-slate-700 rounded transition-colors"
                aria-label="Close chatbot"
              >
                <X size={18} className="text-slate-600 dark:text-slate-400" />
              </button>
            </div>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {showSuggestedQuestions && (
              <div className="space-y-2 mb-4">
                <p className="text-xs text-slate-600 dark:text-slate-400 mb-2">
                  Suggested questions:
                </p>
                <div className="flex flex-wrap gap-2">
                  {SUGGESTED_QUESTIONS.map((question, index) => (
                    <button
                      key={index}
                      onClick={() => handleSuggestedQuestion(question)}
                      disabled={isLoading}
                      className="px-3 py-1.5 text-xs bg-slate-100 dark:bg-slate-700/50 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {question}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((message) => (
              <div
                key={message.id}
                className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[80%] rounded-lg px-4 py-2 ${
                    message.role === "user"
                      ? "bg-gradient-to-r from-blue-500 to-brand-harbour-500 text-white"
                      : "bg-slate-100 dark:bg-slate-700 text-slate-900 dark:text-slate-100"
                  }`}
                >
                  {message.role === "assistant" ? (
                    <div className="text-sm prose prose-sm dark:prose-invert max-w-none">
                      <ReactMarkdown
                        components={{
                          p: ({ children }) => (
                            <p className="mb-2 last:mb-0 text-slate-900 dark:text-slate-100">
                              {children}
                            </p>
                          ),
                          ul: ({ children }) => (
                            <ul className="list-disc list-inside mb-2 space-y-1 text-slate-900 dark:text-slate-100">
                              {children}
                            </ul>
                          ),
                          ol: ({ children }) => (
                            <ol className="list-decimal list-inside mb-2 space-y-1 text-slate-900 dark:text-slate-100">
                              {children}
                            </ol>
                          ),
                          li: ({ children }) => (
                            <li className="ml-2 text-slate-900 dark:text-slate-100">
                              {children}
                            </li>
                          ),
                          strong: ({ children }) => (
                            <strong className="font-semibold text-slate-900 dark:text-slate-100">
                              {children}
                            </strong>
                          ),
                          em: ({ children }) => (
                            <em className="italic text-slate-900 dark:text-slate-100">
                              {children}
                            </em>
                          ),
                          code: ({ children }) => (
                            <code className="bg-slate-200 dark:bg-slate-800/50 px-1.5 py-0.5 rounded text-xs font-mono text-slate-900 dark:text-slate-100">
                              {children}
                            </code>
                          ),
                          h1: ({ children }) => (
                            <h1 className="text-lg font-bold mb-2 mt-3 first:mt-0 text-slate-900 dark:text-slate-100">
                              {children}
                            </h1>
                          ),
                          h2: ({ children }) => (
                            <h2 className="text-base font-bold mb-2 mt-3 first:mt-0 text-slate-900 dark:text-slate-100">
                              {children}
                            </h2>
                          ),
                          h3: ({ children }) => (
                            <h3 className="text-sm font-bold mb-1 mt-2 first:mt-0 text-slate-900 dark:text-slate-100">
                              {children}
                            </h3>
                          ),
                          blockquote: ({ children }) => (
                            <blockquote className="border-l-4 border-slate-400 dark:border-slate-500 pl-3 my-2 italic text-slate-800 dark:text-slate-200">
                              {children}
                            </blockquote>
                          ),
                        }}
                      >
                        {message.content}
                      </ReactMarkdown>
                    </div>
                  ) : (
                    <p className="text-sm whitespace-pre-wrap">
                      {message.content}
                    </p>
                  )}
                  <p className="text-xs mt-1 opacity-70 text-slate-700 dark:text-slate-300">
                    {message.timestamp.toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </p>
                </div>
              </div>
            ))}

            {isLoading && (
              <div className="flex justify-start">
                <div className="bg-slate-100 dark:bg-slate-700 rounded-lg px-4 py-2">
                  <Loader2
                    className="animate-spin text-brand-harbour-500 dark:text-brand-harbour-400"
                    size={16}
                  />
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Input */}
          <div className="p-4 border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 rounded-b-lg">
            {/* Listening indicator */}
            {isListening && (
              <div className="flex items-center gap-2 mb-2 px-1">
                <div className="flex gap-0.5">
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      className="w-1 bg-brand-harbour-500 rounded-full animate-pulse"
                      style={{
                        height: "12px",
                        animationDelay: `${i * 0.15}s`,
                      }}
                    />
                  ))}
                </div>
                <span className="text-xs text-brand-harbour-500 font-medium">
                  Listening ({currentLang.flag} {currentLang.label})…
                </span>
              </div>
            )}

            <div className="flex gap-2">
              {/* Mic button */}
              <button
                onClick={toggleListening}
                disabled={isLoading}
                className={`px-3 py-2 rounded-lg transition-all flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed ${
                  isListening
                    ? "bg-red-500 hover:bg-red-600 shadow-lg shadow-red-500/30"
                    : "bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600"
                }`}
                title={
                  isListening
                    ? "Stop listening"
                    : `Speak (${currentLang.label})`
                }
                aria-label={
                  isListening ? "Stop voice input" : "Start voice input"
                }
              >
                {isListening ? (
                  <MicOff size={18} className="text-white" />
                ) : (
                  <Mic
                    size={18}
                    className="text-slate-600 dark:text-slate-300"
                  />
                )}
              </button>

              <input
                ref={inputRef}
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyPress={handleKeyPress}
                placeholder={
                  isListening
                    ? "Listening…"
                    : `Type or speak in ${currentLang.label}…`
                }
                disabled={isLoading || isListening}
                className="flex-1 px-4 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg focus:outline-none focus:border-brand-harbour-500 focus:ring-1 focus:ring-brand-harbour-500/50 text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-400 disabled:opacity-50"
              />

              <button
                onClick={handleSend}
                disabled={!input.trim() || isLoading}
                className="px-4 py-2 bg-gradient-to-r from-blue-500 to-brand-harbour-500 rounded-lg hover:shadow-lg hover:shadow-blue-500/50 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center"
                aria-label="Send message"
              >
                {isLoading ? (
                  <Loader2 className="animate-spin text-white" size={18} />
                ) : (
                  <Send className="text-white" size={18} />
                )}
              </button>
            </div>

            <p className="text-xs text-slate-500 dark:text-slate-500 mt-2">
              Press Enter to send · Mic to speak · {currentLang.flag}{" "}
              {currentLang.label}
            </p>
          </div>
        </div>
      )}
    </>
  );
}
