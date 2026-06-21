import { getRuntimeEnv } from "../../../../src/runtime-env";
import { corsHeaders } from "../../../../src/http";
import { handleEasyEmailRequest } from "../../../../src/routes/easy-email";

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

export async function POST(request: Request) {
  const env = getRuntimeEnv();
  return handleEasyEmailRequest(request, env);
}
