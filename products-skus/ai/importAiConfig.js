export function loadProductImportAiConfig() {
  const enabled =
    String(process.env.PRODUCT_IMPORT_AI_ENABLED || "false").toLowerCase() === "true" ||
    String(process.env.CATALOG_IMPORT_AI_ENABLED || "false").toLowerCase() === "true";
  return {
    enabled,
    primary: {
      provider: process.env.PRODUCT_IMPORT_PRIMARY_PROVIDER || "openai",
      model:
        process.env.PRODUCT_IMPORT_PRIMARY_MODEL ||
        process.env.OPENAI_IMPORT_MODEL ||
        "gpt-4o-mini",
    },
    supervisor: {
      provider: process.env.PRODUCT_IMPORT_SUPERVISOR_PROVIDER || "google",
      model: process.env.PRODUCT_IMPORT_SUPERVISOR_MODEL || "gemini-2.0-flash",
    },
    tertiaryEnabled:
      String(process.env.PRODUCT_IMPORT_TERTIARY_ENABLED || "false").toLowerCase() === "true",
    supervisionMode: process.env.PRODUCT_IMPORT_SUPERVISION_MODE || "all_ai_and_sensitive",
    batchRows: Number(process.env.PRODUCT_IMPORT_AI_BATCH_ROWS || 25),
    maxAttempts: Number(process.env.PRODUCT_IMPORT_AI_MAX_ATTEMPTS || 3),
    timeoutSeconds: Number(process.env.PRODUCT_IMPORT_AI_TIMEOUT_SECONDS || 60),
    maxParallel: Number(process.env.PRODUCT_IMPORT_AI_MAX_PARALLEL_CALLS || 2),
    maxInputTokensPerJob: Number(process.env.PRODUCT_IMPORT_AI_MAX_INPUT_TOKENS_PER_JOB || 100000),
    maxOutputTokensPerJob: Number(process.env.PRODUCT_IMPORT_AI_MAX_OUTPUT_TOKENS_PER_JOB || 20000),
    maxEstimatedCostUsd: Number(process.env.PRODUCT_IMPORT_AI_MAX_ESTIMATED_COST_USD || 2),
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    googleApiKey: process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || "",
  };
}