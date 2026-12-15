import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";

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
  const credentials =
    process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
      ? {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        }
      : undefined;
  return new LambdaClient({ region, credentials });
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
    const result = await lambda.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "Event",
        Payload: Buffer.from(JSON.stringify({ queue_id: id })),
      }),
    );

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
