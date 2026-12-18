import OpenAI from "openai";
import { createHash } from "node:crypto";
import { loadProductImportAiConfig } from "./importAiConfig.js";
import {
  COLUMN_MAPPING_V1,
  PRIMARY_REVIEW_V1,
  SUPERVISOR_REVIEW_V1,
  PROMPT_VERSION,
} from "./prompts.js";
import {
  mockColumnMapping,
  mockRowReview,
  mockSupervisorReview,
} from "./mockProvider.js";

function digest(obj) {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

async function runOpenAiJson({ model, system, userPayload, schemaName }) {
  const client = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: process.env.MODEL_BASE_URL || undefined,
  });
  const response = await client.chat.completions.create({
    model,
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: JSON.stringify({ untrusted_data: userPayload, schema_name: schemaName }),
      },
    ],
    response_format: { type: "json_object" },
    temperature: 0,
  });
  const text = response.choices?.[0]?.message?.content || "{}";
  return {
    parsed: JSON.parse(text),
    usage: response.usage,
    model: response.model || model,
  };
}

async function runGeminiJson({ model, system, userPayload }) {
  const key = process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GOOGLE_AI_API_KEY not configured");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [
        {
          role: "user",
          parts: [{ text: JSON.stringify({ untrusted_data: userPayload }) }],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Gemini error ${res.status}: ${t.slice(0, 200)}`);
  }
  const body = await res.json();
  const text =
    body.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "{}";
  return { parsed: JSON.parse(text), usage: body.usageMetadata, model };
}

export async function runAiTask(taskType, payload, { useMock = false } = {}) {
  const cfg = loadProductImportAiConfig();
  const started = Date.now();
  let result;
  let provider = "mock";
  let modelActual = "mock";

  try {
    if (!cfg.enabled || useMock) {
      if (taskType === "COLUMN_MAPPING") result = await mockColumnMapping(payload);
      else if (taskType === "SUPERVISOR_REVIEW") result = await mockSupervisorReview(payload);
      else result = await mockRowReview(payload);
    } else if (taskType === "SUPERVISOR_REVIEW" && cfg.supervisor.provider === "google") {
      provider = "google";
      const out = await runGeminiJson({
        model: cfg.supervisor.model,
        system: SUPERVISOR_REVIEW_V1,
        userPayload: payload,
      });
      result = out.parsed;
      modelActual = out.model;
    } else {
      provider = "openai";
      const system =
        taskType === "COLUMN_MAPPING"
          ? COLUMN_MAPPING_V1
          : taskType === "SUPERVISOR_REVIEW"
            ? SUPERVISOR_REVIEW_V1
            : PRIMARY_REVIEW_V1;
      const out = await runOpenAiJson({
        model: cfg.primary.model,
        system,
        userPayload: payload,
        schemaName: taskType,
      });
      result = out.parsed;
      modelActual = out.model;
    }

    return {
      ok: true,
      taskType,
      provider,
      modelRequested: cfg.primary.model,
      modelActual,
      promptVersion: PROMPT_VERSION,
      schemaVersion: "1",
      requestDigest: digest(payload),
      validatedOutput: result,
      latencyMs: Date.now() - started,
      resultStatus: "OK",
    };
  } catch (e) {
    return {
      ok: false,
      taskType,
      provider,
      modelRequested: cfg.primary.model,
      modelActual,
      promptVersion: PROMPT_VERSION,
      schemaVersion: "1",
      requestDigest: digest(payload),
      validatedOutput: null,
      latencyMs: Date.now() - started,
      resultStatus: "FAILED",
      errorMessage: e.message,
    };
  }
}