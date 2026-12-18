import AWS from "aws-sdk";

/**
 * Async invoke of the deployed Python parser Lambda (`depl-parser`).
 * Node only triggers; Lambda claims the queue row and parses.
 *
 * Env:
 *   PARSER_LAMBDA_FUNCTION_NAME | PARSER_LAMBDA_NAME  (default: depl-parser)
 *   PARSER_LAMBDA_REGION | AWS_REGION                 (default: us-east-2)
 * Credentials: default AWS SDK chain (env keys / instance role). Do not hardcode.
 */

export function getParserLambdaFunctionName() {
  return (
    String(
      process.env.PARSER_LAMBDA_FUNCTION_NAME ||
        process.env.PARSER_LAMBDA_NAME ||
        "",
    ).trim() || "depl-parser"
  );
}

export function getParserLambdaRegion() {
  return (
    String(
      process.env.PARSER_LAMBDA_REGION || process.env.AWS_REGION || "",
    ).trim() || "us-east-2"
  );
}

export function isParserLambdaConfigured() {
  const name = String(
    process.env.PARSER_LAMBDA_FUNCTION_NAME || process.env.PARSER_LAMBDA_NAME || "",
  ).trim();
  return Boolean(name);
}

function lambdaClient() {
  const region = getParserLambdaRegion();
  const opts = { region, apiVersion: "2015-03-31" };
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    opts.accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    opts.secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  }
  return new AWS.Lambda(opts);
}

/**
 * Fire-and-forget invoke. Does not wait for parse completion.
 * @param {{ queueId: number|string }} params
 * @returns {Promise<{ invoked: boolean, functionName: string, region: string, statusCode?: number, error?: string }>}
 */
export async function invokeParserLambda({ queueId }) {
  const id = Number(queueId);
  if (!Number.isFinite(id) || id <= 0) {
    return { invoked: false, functionName: "", region: "", error: "invalid queue_id" };
  }

  const functionName = getParserLambdaFunctionName();
  const region = getParserLambdaRegion();
  const lambda = lambdaClient();

  try {
    const result = await lambda
      .invoke({
        FunctionName: functionName,
        InvocationType: "Event",
        Payload: JSON.stringify({ queue_id: id }),
      })
      .promise();

    const statusCode = result?.StatusCode;
    // Async invoke accepted → 202
    const ok = statusCode === 202 || statusCode === 200;
    return {
      invoked: ok,
      functionName,
      region,
      statusCode,
      error: ok ? undefined : `Unexpected Lambda status ${statusCode}`,
    };
  } catch (err) {
    return {
      invoked: false,
      functionName,
      region,
      error: err?.message || String(err),
    };
  }
}

/**
 * Sync rematch: parser re-runs MATCHING_ENTITIES on existing staging.
 * Prefer this over duplicating match logic in Node.
 * @param {{ importId: number|string }} params
 */
export async function invokeParserRematch({ importId }) {
  const id = Number(importId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, error: "invalid file_import_id" };
  }

  const functionName = getParserLambdaFunctionName();
  const region = getParserLambdaRegion();
  const lambda = lambdaClient();

  try {
    const result = await lambda
      .invoke({
        FunctionName: functionName,
        InvocationType: "RequestResponse",
        Payload: JSON.stringify({
          action: "rematch_entities",
          file_import_id: id,
        }),
      })
      .promise();

    const statusCode = result?.StatusCode;
    let payload = {};
    try {
      const raw = result?.Payload;
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : raw != null
              ? String(raw)
              : "{}";
      payload = JSON.parse(text || "{}");
    } catch {
      payload = {};
    }

    if (result?.FunctionError) {
      return {
        ok: false,
        functionName,
        region,
        statusCode,
        error:
          payload?.errorMessage ||
          payload?.message ||
          payload?.error ||
          String(result.FunctionError),
        result: payload,
      };
    }

    const ok = payload?.ok !== false && (statusCode === 200 || statusCode === 201);
    return {
      ok,
      functionName,
      region,
      statusCode,
      error: ok ? undefined : payload?.error || payload?.message || "rematch failed",
      result: payload,
    };
  } catch (err) {
    return {
      ok: false,
      functionName,
      region,
      error: err?.message || String(err),
    };
  }
}
