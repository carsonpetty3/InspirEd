/**
 * Helpers for the asset-admin server: its base URL and links to uploaded source files.
 * (Retrieval and AI now run on the server; see utils/gemini.ts.)
 */

import Constants from "expo-constants";
import { Platform } from "react-native";

export interface Citation {
  id: string;
  sourceTitle: string;
  excerpt: string;
  similarity: number;
  /** Server path e.g. `/uploads/foo.pdf` — join with RAG_API_URL for fetching */
  sourceFilePath?: string;
  assetMongoId?: string;
  // MULTIMODAL-RETRIEVAL-FEATURE: set when this citation is a picture the chat can show.
  mediaType?: "image";
}

// MULTIMODAL-RETRIEVAL-FEATURE: an image the assistant chose to show. the file stays on asset-admin.
export interface RetrievedImage {
  sourceFilePath: string;
  sourceTitle: string;
}

export function getRagApiBaseUrl(): string {
  const raw =
    process.env.EXPO_PUBLIC_RAG_API_URL ||
    Constants.expoConfig?.extra?.RAG_API_URL ||
    Constants.expoConfig?.extra?.RAG_API_BASE_URL ||
    (
      Constants.manifest2?.extra?.expoClient?.extra as
        | {
            RAG_API_URL?: string;
            RAG_API_BASE_URL?: string;
          }
        | undefined
    )?.RAG_API_URL ||
    (
      Constants.manifest2?.extra?.expoClient?.extra as
        | {
            RAG_API_BASE_URL?: string;
          }
        | undefined
    )?.RAG_API_BASE_URL ||
    "";
  return String(raw || "").replace(/\/$/, "");
}

function buildUploadedAssetUrl(
  sourceFilePath: string | undefined,
  ext: RegExp,
): string | null {
  if (!sourceFilePath || !ext.test(sourceFilePath.trim())) return null;
  const base = getRagApiBaseUrl();
  // On the web an empty base means the site's own server (the hosted site serves /uploads).
  if (!base && Platform.OS !== "web") return null;
  const p = sourceFilePath.startsWith("/")
    ? sourceFilePath
    : `/${sourceFilePath}`;
  return `${base}${p}`;
}

/**
 * Full URL to open a citation source PDF in-app (requires `RAG_API_URL` and `sourceFilePath` from asset-admin).
 */
export function buildCitationPdfUrl(sourceFilePath?: string): string | null {
  return buildUploadedAssetUrl(sourceFilePath, /\.pdf$/i);
}

// MULTIMODAL-RETRIEVAL-FEATURE: full URL for a diagram stored under asset-admin /uploads.
export function buildCitationImageUrl(sourceFilePath?: string): string | null {
  return buildUploadedAssetUrl(sourceFilePath, /\.(png|jpe?g|gif|webp)$/i);
}
