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
    } else {
      if (!process.env.OPENAI_API_KEY) {
        throw new Error("OPENAI_API_KEY not configured");
      }
      provider = "openai";
      const isSupervisor = taskType === "SUPERVISOR_REVIEW";
      const model = isSupervisor ? cfg.supervisor.model : cfg.primary.model;
      const system =
        taskType === "COLUMN_MAPPING"
          ? COLUMN_MAPPING_V1
          : isSupervisor
            ? SUPERVISOR_REVIEW_V1
            : PRIMARY_REVIEW_V1;
      const out = await runOpenAiJson({
        model,
        system,
        userPayload: payload,
        schemaName: taskType,
      });
      result = out.parsed;
      modelActual = out.model;
    }

    const modelRequested =
      taskType === "SUPERVISOR_REVIEW" ? cfg.supervisor.model : cfg.primary.model;

    return {
      ok: true,
      taskType,
      provider,
      modelRequested,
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
      modelRequested:
        taskType === "SUPERVISOR_REVIEW" ? cfg.supervisor.model : cfg.primary.model,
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