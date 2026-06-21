import type { Env } from "../env";
import { corsHeaders, json } from "../http";
import easyEmailAgent from "easy-email-pro-core/ai/agent";
import type {
  EasyEmailAgentEvent,
  EasyEmailAgentImageRequest,
  EasyEmailAgentRequest,
  EasyEmailAgentTextResponse,
} from "easy-email-pro-core/ai/agent";

const DEFAULT_AI_TEXT_MODEL = "gpt-5.4-mini";
const DEFAULT_AI_IMAGE_MODEL = "openai/gpt-image-1-mini";
const DEFAULT_AI_IMAGE_QUALITY = "medium";

const {
  createEasyEmailAgentSession,
  createEasyEmailImageResultEvent,
  createEasyEmailIntentRequest,
  createEasyEmailPlannerRequest,
  parseEasyEmailIntentResponse,
  resolveEasyEmailAgentTextResponse,
} = easyEmailAgent;

function trimTrailingSlash(value: string) {
  return value.replace(/\/+$/, "");
}

function optionalEnv(env: Env, key: keyof Env) {
  const value = env[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requiredEnv(env: Env, key: keyof Env) {
  const value = optionalEnv(env, key);
  if (!value) {
    throw new Error(`${key} is not configured`);
  }
  return value;
}

function cloudflareAiGatewayBaseUrl(env: Env) {
  return trimTrailingSlash(
    requiredEnv(env, "CLOUDFLARE_AI_GATEWAY_BASE_URL"),
  );
}

function openAiModel(env: Env) {
  return optionalEnv(env, "AI_TEXT_MODEL") || DEFAULT_AI_TEXT_MODEL;
}

function openAiImageModel(env: Env) {
  return optionalEnv(env, "AI_IMAGE_MODEL") || DEFAULT_AI_IMAGE_MODEL;
}

function cloudflareImageModel(env: Env) {
  const model = openAiImageModel(env);
  return model.includes("/") ? model : `openai/${model}`;
}

function openAiImageQuality(env: Env) {
  return optionalEnv(env, "AI_IMAGE_QUALITY") || DEFAULT_AI_IMAGE_QUALITY;
}

function openAiEndpoint(env: Env, path: string) {
  return `${cloudflareAiGatewayBaseUrl(env)}${
    path.startsWith("/") ? path : `/${path}`
  }`;
}

function cloudflareAiRestEndpoint(env: Env) {
  const url = new URL(cloudflareAiGatewayBaseUrl(env));
  const parts = url.pathname.split("/").filter(Boolean);
  const v1Index = parts.indexOf("v1");
  const accountId = v1Index >= 0 ? parts[v1Index + 1] : undefined;
  if (!accountId) {
    throw new Error("CLOUDFLARE_AI_GATEWAY_BASE_URL is invalid");
  }
  return `${url.origin}/client/v4/accounts/${accountId}/ai/run`;
}

function cloudflareAiGatewayId(env: Env) {
  const url = new URL(cloudflareAiGatewayBaseUrl(env));
  const parts = url.pathname.split("/").filter(Boolean);
  const v1Index = parts.indexOf("v1");
  const gatewayId = v1Index >= 0 ? parts[v1Index + 2] : undefined;
  if (!gatewayId) {
    throw new Error("CLOUDFLARE_AI_GATEWAY_BASE_URL is invalid");
  }
  return gatewayId;
}

function openAiAuthHeaders(env: Env) {
  const token = requiredEnv(env, "CF_TOKEN");
  return {
    "cf-aig-authorization": `Bearer ${token}`,
  };
}

function openAiImageAuthHeaders(env: Env) {
  const token = requiredEnv(env, "CF_TOKEN");
  return {
    authorization: `Bearer ${token}`,
  };
}

function openAiJsonHeaders(env: Env) {
  return {
    ...openAiAuthHeaders(env),
    "content-type": "application/json",
  };
}

function openAiImageJsonHeaders(env: Env) {
  return {
    ...openAiImageAuthHeaders(env),
    "cf-aig-gateway-id": cloudflareAiGatewayId(env),
    "content-type": "application/json",
  };
}

async function readJson<T>(request: Request): Promise<T | Response> {
  try {
    return (await request.json()) as T;
  } catch {
    return json({ error: "invalid_json" }, { status: 400 });
  }
}

function sseResponse(stream: ReadableStream<Uint8Array>) {
  return new Response(stream, {
    headers: {
      ...corsHeaders(),
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

async function writeSse(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  seqRef: { value: number },
  type: string,
  payload: unknown,
) {
  const event = {
    seq: ++seqRef.value,
    type,
    payload,
    createdAt: new Date().toISOString(),
  };
  await writer.write(
    new TextEncoder().encode(
      `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`,
    ),
  );
}

async function writeAgentEvent(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  seqRef: { value: number },
  event: EasyEmailAgentEvent,
) {
  await writeSse(writer, seqRef, event.type, event.payload);
}

async function createTextResponse(
  env: Env,
  body: Record<string, any>,
): Promise<EasyEmailAgentTextResponse> {
  const rawResponse = await fetch(openAiEndpoint(env, "/responses"), {
    method: "POST",
    headers: openAiJsonHeaders(env),
    body: JSON.stringify({
      model: openAiModel(env),
      ...body,
    }),
  });

  const responseText = await rawResponse.text();
  let payload: Record<string, any> | null = null;
  if (rawResponse.ok && responseText) {
    payload = JSON.parse(responseText) as Record<string, any>;
  }

  return {
    ok: rawResponse.ok,
    status: rawResponse.status,
    payload,
    text: async () => responseText,
  };
}

function extractGeneratedImage(payload: Record<string, any>) {
  const image = Array.isArray(payload.data) ? payload.data[0] : null;
  if (!image || typeof image !== "object") return null;
  const record = image as Record<string, any>;
  const b64Json = typeof record.b64_json === "string" ? record.b64_json : null;
  if (!b64Json) return null;
  return {
    b64Json,
    revisedPrompt:
      typeof record.revised_prompt === "string"
        ? record.revised_prompt
        : typeof record.revisedPrompt === "string"
          ? record.revisedPrompt
          : undefined,
  };
}

function dataUrlToBlob(dataUrl: string) {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/);
  if (!match) return null;
  const mimeType = match[1] || "application/octet-stream";
  const isBase64 = Boolean(match[2]);
  const data = match[3] || "";
  const bytes = isBase64
    ? Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(data));
  return new Blob([bytes], { type: mimeType });
}

async function imageAttachmentToDataUrl(
  image: EasyEmailAgentImageRequest["images"][number],
) {
  const source = image.dataUrl || image.url;
  if (!source) return null;
  if (source.startsWith("data:")) return source;

  const blob = await fetch(source).then(async (response) => {
    if (!response.ok) return null;
    return response.blob();
  });
  if (!blob) return null;

  return blobToDataUrl(blob);
}

function imageSizePayload(size: EasyEmailAgentImageRequest["size"]) {
  return size === "auto" ? {} : { size };
}

function bytesToBase64(bytes: Uint8Array) {
  let value = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    value += String.fromCharCode(...bytes.slice(index, index + chunkSize));
  }
  return btoa(value);
}

async function blobToDataUrl(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return `data:${blob.type || "image/png"};base64,${bytesToBase64(bytes)}`;
}

async function resolveGeneratedImage(payload: Record<string, any>) {
  const image = extractGeneratedImage(payload);
  if (image) {
    return {
      dataUrl: `data:image/png;base64,${image.b64Json}`,
      revisedPrompt: image.revisedPrompt,
    };
  }

  const result =
    payload.result && typeof payload.result === "object"
      ? (payload.result as Record<string, any>)
      : null;
  const imageUrl = typeof result?.image === "string" ? result.image : null;
  if (!imageUrl) return null;
  if (imageUrl.startsWith("data:")) {
    return { dataUrl: imageUrl, revisedPrompt: undefined };
  }

  const response = await fetch(imageUrl);
  if (!response.ok) return null;
  return {
    dataUrl: await blobToDataUrl(await response.blob()),
    revisedPrompt: undefined,
  };
}

async function runCloudflareImage(
  env: Env,
  input: Record<string, any>,
) {
  if (env.AI) {
    const payload = (await env.AI.run(
      cloudflareImageModel(env),
      input,
      {
        gateway: {
          id: cloudflareAiGatewayId(env),
        },
      },
    )) as Record<string, any>;
    return {
      ok: true,
      status: 200,
      payload,
      text: async () => JSON.stringify(payload),
    };
  }

  const rawResponse = await fetch(cloudflareAiRestEndpoint(env), {
    method: "POST",
    headers: openAiImageJsonHeaders(env),
    body: JSON.stringify({
      model: cloudflareImageModel(env),
      input,
    }),
  });

  const responseText = await rawResponse.text();
  return {
    ok: rawResponse.ok,
    status: rawResponse.status,
    payload: rawResponse.ok && responseText ? JSON.parse(responseText) : null,
    text: async () => responseText,
  };
}

async function createImageGeneration(
  env: Env,
  input: EasyEmailAgentImageRequest,
) {
  return runCloudflareImage(env, {
    prompt: input.prompt,
    quality: openAiImageQuality(env),
    ...imageSizePayload(input.size),
  });
}

async function createImageEdit(env: Env, input: EasyEmailAgentImageRequest) {
  const images: string[] = [];
  for (const image of input.images.slice(0, 4)) {
    const dataUrl = await imageAttachmentToDataUrl(image);
    if (dataUrl) images.push(dataUrl);
  }

  return runCloudflareImage(env, {
    prompt: input.prompt,
    images,
    quality: openAiImageQuality(env),
    ...imageSizePayload(input.size),
  });
}

function imageAction(input: EasyEmailAgentImageRequest) {
  return input.action === "edit" && input.images.length ? "edit" : "generate";
}

async function createImage(env: Env, input: EasyEmailAgentImageRequest) {
  const action = imageAction(input);
  const response =
    action === "edit"
      ? await createImageEdit(env, input)
      : await createImageGeneration(env, input);
  if (!response.ok) {
    throw new Error(
      `OpenAI image ${action} request failed: ${response.status} ${await response.text()}`,
    );
  }

  const image = response.payload
    ? await resolveGeneratedImage(response.payload)
    : null;
  if (!image)
    throw new Error(`OpenAI image ${action} response did not include an image`);

  return {
    id: `ai-image-${Date.now()}`,
    name: action === "edit" ? "edited-image.png" : "generated-image.png",
    mimeType: "image/png",
    dataUrl: image.dataUrl,
    url: undefined,
    revisedPrompt: image.revisedPrompt,
    model: cloudflareImageModel(env),
    size: input.size,
  };
}

function createEasyEmailResponseStream(body: EasyEmailAgentRequest, env: Env) {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const seqRef = { value: 0 };

  queueMicrotask(async () => {
    try {
      const session = createEasyEmailAgentSession(body);
      await writeSse(writer, seqRef, "status", { status: "RUNNING" });
      if (session.images.length) {
        await writeSse(writer, seqRef, "input", {
          text: `${session.images.length} image attachment(s)`,
        });
      }

      let intent = parseEasyEmailIntentResponse(null);
      if (!body.decisionResponse) {
        const intentResponse = await createTextResponse(
          env,
          createEasyEmailIntentRequest(session),
        );
        if (intentResponse.ok) {
          intent = parseEasyEmailIntentResponse(intentResponse.payload);
        }
      }

      let plannerResponse = await createTextResponse(
        env,
        createEasyEmailPlannerRequest(session, intent),
      );
      if (!plannerResponse.ok) {
        throw new Error(
          `AI request failed: ${plannerResponse.status} ${await plannerResponse.text()}`,
        );
      }

      let resolved = await resolveEasyEmailAgentTextResponse({
        session,
        intent,
        payload: plannerResponse.payload,
        model: openAiModel(env),
      });
      if (resolved.retry && intent === "action") {
        plannerResponse = await createTextResponse(
          env,
          createEasyEmailPlannerRequest(session, intent, resolved.retry),
        );
        if (!plannerResponse.ok) {
          throw new Error(
            `AI request failed: ${plannerResponse.status} ${await plannerResponse.text()}`,
          );
        }
        resolved = await resolveEasyEmailAgentTextResponse({
          session,
          intent,
          payload: plannerResponse.payload,
          model: openAiModel(env),
        });
        if (resolved.retry) {
          throw new Error(resolved.retry.reason);
        }
      }
      for (const event of resolved.events) {
        await writeAgentEvent(writer, seqRef, event);
      }

      if (resolved.imageStep) {
        const image = await createImage(env, resolved.imageStep.request);
        await writeAgentEvent(
          writer,
          seqRef,
          createEasyEmailImageResultEvent({
            imageStep: resolved.imageStep,
            image,
          }),
        );
      }

      await writeSse(writer, seqRef, "status", {
        status: "FINISHED",
        exitCode: 0,
      });
    } catch (error) {
      await writeSse(writer, seqRef, "error", {
        message:
          error instanceof Error ? error.message : "openai_stream_failed",
      }).catch(() => undefined);
      await writeSse(writer, seqRef, "status", {
        status: "ERROR",
        exitCode: 1,
      }).catch(() => undefined);
    } finally {
      await writer.close().catch(() => undefined);
    }
  });

  return stream.readable;
}

export async function handleEasyEmailRequest(request: Request, env: Env) {
  try {
    requiredEnv(env, "CLOUDFLARE_AI_GATEWAY_BASE_URL");
    requiredEnv(env, "CF_TOKEN");
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "env_not_configured" },
      { status: 500 },
    );
  }

  const body = await readJson<EasyEmailAgentRequest>(request);
  if (body instanceof Response) return body;
  const text = body.prompt?.text?.trim();
  if (!text) {
    return json({ error: "prompt.text is required" }, { status: 400 });
  }

  return sseResponse(createEasyEmailResponseStream(body, env));
}
