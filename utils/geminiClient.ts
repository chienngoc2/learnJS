import { GoogleGenerativeAI } from "@google/generative-ai";
import { Groq } from "groq-sdk";
import dotenv from "dotenv";

dotenv.config();

const GroqConstructor: any = (Groq as any)?.Groq || Groq;
export const GROQ_FALLBACK_MODELS = [
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
] as const;

const COOLDOWN_MS = 10 * 60 * 1000; // 10 phút cooldown khi key bị 429/hết quota
const keyCooldownUntil = new Map<string, number>();

/**
 * Thu thập toàn bộ Gemini API Keys từ biến môi trường:
 * - GEMINI_API_KEYS (phân tách bởi dấu phẩy)
 * - GEMINI_API_KEY, GEMINI_API_KEY_2, GEMINI_API_KEY_3, ...
 */
export function getConfiguredGeminiKeys(): string[] {
  const keys: string[] = [];

  if (process.env.GEMINI_API_KEYS) {
    for (const raw of process.env.GEMINI_API_KEYS.split(",")) {
      const k = raw.trim();
      if (k && !keys.includes(k)) keys.push(k);
    }
  }

  const singleEnvNames = [
    "GEMINI_API_KEY",
    "GEMINI_API_KEY_2",
    "GEMINI_API_KEY_3",
    "GEMINI_API_KEY_4",
    "GEMINI_API_KEY_5",
  ];
  for (const name of singleEnvNames) {
    const k = (process.env[name] || "").trim();
    if (k && !keys.includes(k)) keys.push(k);
  }

  return keys;
}

function isQuotaOrAuthError(err: any): boolean {
  const msg = String(err?.message || "").toLowerCase();
  const status = err?.status || err?.response?.status;
  return (
    status === 429 ||
    status === 401 ||
    status === 403 ||
    msg.includes("429") ||
    msg.includes("quota") ||
    msg.includes("resource_exhausted") ||
    msg.includes("too many requests") ||
    msg.includes("api_key_invalid") ||
    msg.includes("api key not valid")
  );
}

/**
 * Thực thi một tác vụ Gemini với cơ chế xoay vòng khóa tự động.
 * Nếu key hiện tại hết token/quota (429), tự động đánh dấu cooldown và xoay sang key kế tiếp.
 */
export async function withGeminiRotation<T>(
  runner: (client: GoogleGenerativeAI, apiKey: string, keyIndex: number) => Promise<T>
): Promise<T> {
  const allKeys = getConfiguredGeminiKeys();
  if (allKeys.length === 0) {
    throw new Error("Chưa cấu hình GEMINI_API_KEY hoặc GEMINI_API_KEY_2 trong biến môi trường.");
  }

  const now = Date.now();
  // Ưu tiên các key chưa bị cooldown trước, sau đó mới thử lại các key đang cooldown
  const readyKeys = allKeys.filter((k) => (keyCooldownUntil.get(k) || 0) <= now);
  const coolingKeys = allKeys.filter((k) => (keyCooldownUntil.get(k) || 0) > now);
  const orderedKeys = [...readyKeys, ...coolingKeys];

  let lastError: any = null;

  for (let i = 0; i < orderedKeys.length; i++) {
    const apiKey = orderedKeys[i];
    const keyIndex = allKeys.indexOf(apiKey) + 1;
    try {
      const client = new GoogleGenerativeAI(apiKey);
      return await runner(client, apiKey, keyIndex);
    } catch (err: any) {
      lastError = err;
      if (isQuotaOrAuthError(err)) {
        keyCooldownUntil.set(apiKey, Date.now() + COOLDOWN_MS);
        console.warn(
          `🔄 [Gemini Key Rotation] Key #${keyIndex} gặp giới hạn/lỗi (${err.message}). Đang xoay sang key tiếp theo...`
        );
      } else {
        // Lỗi model không tồn tại hoặc 503 tạm thời -> vẫn thử tiếp nếu cần, hoặc ném cho caller xử lý model fallback
        throw err;
      }
    }
  }

  throw lastError || new Error("Tất cả Gemini API key đều đã hết hạn mức.");
}

export const GEMINI_FLASH_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3-flash-preview",
] as const;

export function isLocationBlockedError(err: any): boolean {
  const msg = String(err?.message || "").toLowerCase();
  return msg.includes("user location is not supported");
}

/**
 * Thử gọi Gemini qua các model/key; nếu tất cả thất bại (ví dụ Render bị chặn vùng 400 hoặc 503/429),
 * tự động fallback sang Groq (qwen3.8-27b / gpt-oss-120b) để server luôn hoạt động.
 */
export async function generateWithGeminiOrGroq(
  prompt: string,
  options?: { json?: boolean; temperature?: number; timeoutMs?: number }
): Promise<string> {
  const isJson = options?.json ?? false;
  const temperature = options?.temperature ?? 0.2;
  const timeoutMs = options?.timeoutMs ?? 0;

  let geminiErr: any = null;
  if (getConfiguredGeminiKeys().length > 0) {
    try {
      return await withGeminiRotation(async (client) => {
        let lastErr: any;
        for (const m of GEMINI_FLASH_MODELS) {
          try {
            const model = client.getGenerativeModel({
              model: m,
              generationConfig: {
                ...(isJson ? { responseMimeType: "application/json" } : {}),
                temperature,
              },
            });
            const call = model.generateContent(prompt);
            const res = timeoutMs > 0
              ? await Promise.race([
                  call,
                  new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error(`Timeout ${timeoutMs}ms on ${m}`)), timeoutMs)
                  ),
                ])
              : await call;
            const txt = res.response.text();
            if (txt) return txt;
          } catch (err: any) {
            lastErr = err;
            if (isLocationBlockedError(err) || isQuotaOrAuthError(err)) {
              throw err;
            }
          }
        }
        throw lastErr || new Error("All Gemini models failed");
      });
    } catch (err: any) {
      geminiErr = err;
      console.warn(`⚠️ [AI Fallback] Gemini lỗi (${err?.message}). Chuyển sang Groq...`);
    }
  }

  const groqKey = (process.env.GROQ_API_KEY || "").trim();
  if (!groqKey) {
    throw geminiErr || new Error("Chưa cấu hình GROQ_API_KEY để fallback.");
  }

  const groq = new GroqConstructor({ apiKey: groqKey });
  let groqErr: any = null;
  for (const gm of GROQ_FALLBACK_MODELS) {
    try {
      const completion = await groq.chat.completions.create({
        model: gm,
        messages: [{ role: "user", content: prompt }],
        temperature,
        ...(isJson ? { response_format: { type: "json_object" } } : {}),
      });
      const content = completion?.choices?.[0]?.message?.content?.trim();
      if (content) return content;
    } catch (err: any) {
      groqErr = err;
      console.warn(`⚠️ [Groq Fallback] Model ${gm} lỗi: ${err?.message}`);
    }
  }

  throw groqErr || geminiErr || new Error("Không thể kết nối AI lúc này.");
}

export function getGeminiKeyCount(): number {
  return getConfiguredGeminiKeys().length;
}
