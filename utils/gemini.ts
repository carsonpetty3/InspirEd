// AI features. Every call goes to the asset-admin server (/api/ai/* and /api/rag/chat),
// which holds the Gemini key, so no key ships in the app or the website.
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import { Citation, RetrievedImage, getRagApiBaseUrl } from "./rag";

export type { Citation } from "./rag";

/** Vercel caps a request at 4.5 MB; base64 audio is a third larger than the file. */
const MAX_AUDIO_BASE64_CHARS = 4 * 1024 * 1024;

async function callServer<T>(path: string, body: unknown): Promise<T> {
  const base = getRagApiBaseUrl();
  // On the web an empty base means the site's own server; the phone app needs RAG_API_URL.
  if (!base && Platform.OS !== "web") {
    throw new Error(
      "The app is not connected to the InspirEd server. Set EXPO_PUBLIC_RAG_API_URL.",
    );
  }
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(
      "Connection problem. Please check your internet connection and try again.",
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      (data as { error?: string }).error ||
        "The AI request failed. Please try again.",
    );
  }
  return data as T;
}

async function readAudioBase64(
  uri: string,
): Promise<{ data: string; mimeType?: string }> {
  if (Platform.OS !== "web") {
    return {
      data: await FileSystem.readAsStringAsync(uri, {
        encoding: FileSystem.EncodingType.Base64,
      }),
    };
  }
  // On the web the recording is a blob: URL.
  const blob = await (await fetch(uri)).blob();
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return {
    data: dataUrl.slice(dataUrl.indexOf(",") + 1),
    mimeType: blob.type || undefined,
  };
}

export interface TranscriptionResult {
  transcription: string;
  summary: string;
}

export async function transcribeAndSummarizeAudio(
  audioUri: string,
  mimeType: string = "audio/webm",
  readingLevel?: number,
): Promise<TranscriptionResult> {
  const audio = await readAudioBase64(audioUri);
  if (audio.data.length > MAX_AUDIO_BASE64_CHARS) {
    throw new Error(
      "This recording is too long to process online. Please keep recordings under about 3 minutes.",
    );
  }
  return callServer<TranscriptionResult>("/api/ai/transcribe", {
    audioBase64: audio.data,
    mimeType: audio.mimeType || mimeType,
    readingLevel,
  });
}

export type VisitExtraction = {
  keyPoints: string[];
  diagnoses: string[];
  actions: string[];
  medicalTerms: { term: string; explanation: string }[];
};

export async function extractVisitDetails(
  transcription: string,
  readingLevel: number = 8,
): Promise<VisitExtraction> {
  try {
    return await callServer<VisitExtraction>("/api/ai/extract-visit", {
      transcription,
      readingLevel,
    });
  } catch (error) {
    console.error("Failed to extract visit details:", error);
    return { keyPoints: [], diagnoses: [], actions: [], medicalTerms: [] };
  }
}

const DEFAULT_PLANNER_QUESTIONS = [
  "How is my child's lung function progressing?",
  "Are there any new treatment options we should consider?",
  "What symptoms should I watch for?",
  "How can we improve daily care routines?",
];

export async function suggestPlannerQuestions(
  visits: {
    summary?: string | null;
    diagnoses?: string[];
    actions?: string[];
  }[],
): Promise<string[]> {
  try {
    const { questions } = await callServer<{ questions: string[] }>(
      "/api/ai/planner-questions",
      {
        visits: visits.slice(0, 3),
      },
    );
    return questions.length ? questions : DEFAULT_PLANNER_QUESTIONS;
  } catch (error) {
    console.error("Failed to suggest planner questions:", error);
    return DEFAULT_PLANNER_QUESTIONS;
  }
}

export async function askQuestionWithGemini(
  question: string,
  visitContext: {
    summary?: string | null;
    transcription?: string | null;
    keyPoints?: string[];
    diagnoses?: string[];
    actions?: string[];
    medicalTerms?: { term: string; explanation: string }[];
  },
  readingLevel: number = 8,
): Promise<string> {
  try {
    const { answer } = await callServer<{ answer: string }>(
      "/api/ai/visit-question",
      {
        question,
        visitContext,
        readingLevel,
      },
    );
    return answer;
  } catch (error) {
    console.error("Visit Q&A error:", error);
    return "I'm having trouble answering your question right now. Please try again in a moment.";
  }
}

export interface LessonSection {
  title: string;
  content: string;
  keyTakeaway?: string;
}

export interface GeneratedLesson {
  introduction: string;
  sections: LessonSection[];
  summary: string;
  practicalTips: string[];
}

export async function generateModuleLesson(
  moduleTitle: string,
  moduleDescription: string,
  topics: string[],
  difficulty: string,
  readingLevel: number = 8,
): Promise<GeneratedLesson> {
  try {
    return await callServer<GeneratedLesson>("/api/ai/lesson", {
      moduleTitle,
      moduleDescription,
      topics,
      difficulty,
      readingLevel,
    });
  } catch (error) {
    console.error("Lesson generation error:", error);
    return {
      introduction:
        "We're having trouble loading this lesson right now. Please try again in a moment, or use the AI Assistant below to ask questions about this topic.",
      sections: [
        {
          title: "Content Unavailable",
          content:
            "The lesson content couldn't be generated at this time. You can still learn about this topic by asking the AI Learning Assistant questions.",
          keyTakeaway:
            "Try refreshing or ask the AI Assistant for help with this topic.",
        },
      ],
      summary: "Please try again later or use the AI Assistant for help.",
      practicalTips: [
        "Ask the AI Assistant about specific topics you'd like to learn about",
      ],
    };
  }
}

export interface EducationalResponse {
  answer: string;
  citations: Citation[];
  // MULTIMODAL-RETRIEVAL-FEATURE: diagrams the assistant cited and the chat should show.
  images: RetrievedImage[];
}

export async function askEducationalQuestion(
  question: string,
  conversationHistory: { text: string; isUser: boolean }[] = [],
  readingLevel: number = 8,
): Promise<EducationalResponse> {
  try {
    const data = await callServer<Partial<EducationalResponse>>(
      "/api/rag/chat",
      {
        question,
        readingLevel,
        conversationHistory,
        topK: 5,
        clinicalReviewedOnly: false,
      },
    );
    return {
      answer:
        data.answer ||
        "I'm sorry, I couldn't generate a response. Please try asking your question again.",
      citations: data.citations ?? [],
      images: data.images ?? [],
    };
  } catch (error) {
    console.error("Education chat error:", error);
    return {
      answer:
        "I'm having trouble answering your question right now. Please try again in a moment.",
      citations: [],
      images: [],
    };
  }
}
