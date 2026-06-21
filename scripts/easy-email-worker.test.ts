import assert from "node:assert/strict";
import { POST } from "../app/v1/easy-email/respond-stream/route.ts";
import { handleEasyEmailRequest } from "../src/routes/easy-email.ts";

type CapturedFetch = {
  url: string;
  body: any;
  headers: Record<string, string>;
};

function responsePayload(output: unknown) {
  if (output && typeof output === "object" && "output" in output) {
    return output;
  }
  return {
    output: [
      {
        type: "message",
        content: [
          {
            type: "output_text",
            text: JSON.stringify(output),
          },
        ],
      },
    ],
    output_text: JSON.stringify(output),
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  };
}

function modeClassifierOutput(mode: "default" | "reference_rewrite") {
  return {
    intent: mode === "reference_rewrite" ? "reference_rewrite" : "action",
    confidence: "high",
    reason: mode === "reference_rewrite" ? "whole template rewrite from reference image" : "normal edit",
  };
}

const minimalPageTemplate = {
  subject: "Welcome",
  content: {
    type: "page",
    data: {},
    attributes: { width: "600px" },
    children: [
      {
        type: "standard-section",
        data: {},
        attributes: {},
        children: [
          {
            type: "standard-column",
            data: {},
            attributes: {},
            children: [
              {
                type: "standard-paragraph",
                data: {},
                attributes: {},
                children: [{ text: "Hello" }],
              },
            ],
          },
        ],
      },
    ],
  },
};

function ssePayload(output: unknown) {
  const event = {
    type: "response.output_text.delta",
    delta: JSON.stringify(output),
  };
  return `data: ${JSON.stringify(event)}\n\n`;
}

function parseSse(buffer: string) {
  return buffer
    .split(/\n\n|\r\n\r\n/)
    .filter(Boolean)
    .map((chunk) => {
      const data = chunk
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trimStart();
      return data ? JSON.parse(data) : null;
    })
    .filter(Boolean);
}

function serializeRequestBody(body: BodyInit | null | undefined) {
  if (!body) return null;
  if (body instanceof FormData) {
    const entries = Array.from((body as any).entries()) as Array<[string, any]>;
    return {
      __formData: entries.map(([key, value]) => ({
        key,
        value: typeof value === "string" ? value : undefined,
        name:
          typeof value === "object" && value && "name" in value
            ? String(value.name)
            : undefined,
        type:
          typeof value === "object" && value && "type" in value
            ? String(value.type)
            : undefined,
      })),
    };
  }
  return JSON.parse(String(body));
}

function serializeHeaders(headers: HeadersInit | undefined) {
  const serialized: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    serialized[key] = value;
  });
  return serialized;
}

async function readStream(response: Response) {
  assert(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return parseSse(text);
}

function defaultAiEnv() {
  return {
    CLOUDFLARE_AI_GATEWAY_BASE_URL:
      "https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/openai",
    CF_TOKEN: "test-cf-token",
  };
}

async function runWorker(input: {
  output: unknown | unknown[];
  prompt?: string;
  editorContext?: unknown;
  images?: Array<Record<string, unknown>>;
  history?: unknown;
  template?: unknown;
  env?: Record<string, unknown>;
}) {
  const captured: CapturedFetch[] = [];
  const outputs = Array.isArray(input.output) ? [...input.output] : [input.output];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    const body = serializeRequestBody(init?.body);
    captured.push({
      url: requestUrl,
      body,
      headers: serializeHeaders(init?.headers),
    });

    if (requestUrl.endsWith("/ai/run")) {
      return Response.json({
        result: { image: "data:image/png;base64,aW1hZ2U=" },
        state: "Completed",
      });
    }

    if (requestUrl.endsWith("/responses")) {
      const output = outputs.length > 1 ? outputs.shift() : outputs[0];
      if (body?.stream === true) {
        return new Response(ssePayload(output), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json(responsePayload(output));
    }

    return new Response("not mocked", { status: 500 });
  }) as typeof fetch;

  try {
    const response = await handleEasyEmailRequest(
      new Request("https://worker.test/v1/easy-email/respond-stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: { text: input.prompt || "生成一张图" },
          template: input.template || { subject: "Test", content: { type: "page", children: [] } },
          editorContext: input.editorContext,
          images: input.images || [],
          history: input.history,
        }),
      }),
      { ...defaultAiEnv(), ...input.env } as any,
    );
    assert(response);
    const events = await readStream(response);
    return { captured, events };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function runPostRoute(input: { output: unknown; env?: Record<string, string | undefined> }) {
  const captured: CapturedFetch[] = [];
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    AI_IMAGE_MODEL: process.env.AI_IMAGE_MODEL,
    AI_IMAGE_QUALITY: process.env.AI_IMAGE_QUALITY,
    AI_TEXT_MODEL: process.env.AI_TEXT_MODEL,
    CLOUDFLARE_AI_GATEWAY_BASE_URL:
      process.env.CLOUDFLARE_AI_GATEWAY_BASE_URL,
    CF_TOKEN: process.env.CF_TOKEN,
  };

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const requestUrl =
      typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    captured.push({
      url: requestUrl,
      body: serializeRequestBody(init?.body),
      headers: serializeHeaders(init?.headers),
    });
    return Response.json(responsePayload(input.output));
  }) as typeof fetch;

  try {
    Object.assign(process.env, {
      CLOUDFLARE_AI_GATEWAY_BASE_URL:
        "https://gateway.ai.cloudflare.com/v1/route-account/route-gateway/openai",
      CF_TOKEN: "route-token",
      ...input.env,
    });

    const response = await POST(
      new Request("https://worker.test/v1/easy-email/respond-stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: { text: "帮我优化模板" },
          template: { subject: "Test", content: { type: "page", children: [] } },
          images: [],
          history: null,
        }),
      }),
    );
    const events = response.status === 200 ? await readStream(response) : [];
    return { captured, events, response };
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function easyEmailPlannerRequest(captured: CapturedFetch[]) {
  return captured
    .filter((item) => item.url.endsWith("/responses"))
    .find(
      (item) =>
        item.body?.text?.format?.name === "easy_email_planner_response" ||
        item.body?.text?.format?.name === "easy_email_action_response" ||
        item.body?.text?.format?.name === "easy_email_ask_response" ||
        item.body?.text?.format?.name === "easy_email_reference_rewrite_response",
    );
}

function intentRouterRequest(captured: CapturedFetch[]) {
  return captured
    .filter((item) => item.url.endsWith("/responses"))
    .find((item) => item.body?.text?.format?.name === "easy_email_intent_router_response");
}

async function testCloudflareGatewayUsesMinimalEnvironmentValues() {
  const { captured } = await runWorker({
    prompt: "帮我优化模板",
    env: {
      CLOUDFLARE_AI_GATEWAY_BASE_URL:
        "https://gateway.ai.cloudflare.com/v1/customer-account/customer-gateway/openai/",
      CF_TOKEN: "customer-cf-token",
    },
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "可以。" },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  assert(planner, "planner request was not sent");
  assert.equal(
    planner.url,
    "https://gateway.ai.cloudflare.com/v1/customer-account/customer-gateway/openai/responses",
  );
  assert.equal(planner.headers.authorization, undefined);
  assert.equal(planner.headers["cf-aig-authorization"], "Bearer customer-cf-token");
  assert.equal(planner.body.model, "gpt-5.4-mini");
}

async function testCloudflareGatewayModelEnvironmentOverridesDefaults() {
  const { captured } = await runWorker({
    prompt: "帮我优化模板",
    env: {
      AI_TEXT_MODEL: "customer-text-model",
    },
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "可以。" },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  assert(planner, "planner request was not sent");
  assert.equal(planner.body.model, "customer-text-model");
}

async function testMissingCloudflareGatewayTokenFailsFast() {
  const response = await handleEasyEmailRequest(
    new Request("https://worker.test/v1/easy-email/respond-stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: { text: "帮我优化模板" },
        template: { subject: "Test", content: { type: "page", children: [] } },
        images: [],
        history: null,
      }),
    }),
    {
      ...defaultAiEnv(),
      CF_TOKEN: undefined,
    } as any,
  );
  assert(response, "route should return a response");
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "CF_TOKEN is not configured",
  });
}

async function testMissingCloudflareGatewayBaseUrlFailsFast() {
  const response = await handleEasyEmailRequest(
    new Request("https://worker.test/v1/easy-email/respond-stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: { text: "帮我优化模板" },
        template: { subject: "Test", content: { type: "page", children: [] } },
        images: [],
        history: null,
      }),
    }),
    {
      ...defaultAiEnv(),
      CLOUDFLARE_AI_GATEWAY_BASE_URL: undefined,
    } as any,
  );
  assert(response, "route should return a response");
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "CLOUDFLARE_AI_GATEWAY_BASE_URL is not configured",
  });
}

async function testRouteDoesNotRequireApiBearerTokenOrAllowedOrigins() {
  const { captured, response } = await runPostRoute({
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "可以。" },
    },
    env: {
      AI_IMAGE_MODEL: undefined,
      AI_IMAGE_QUALITY: undefined,
      AI_TEXT_MODEL: undefined,
    },
  });

  assert.equal(response.status, 200);
  const planner = easyEmailPlannerRequest(captured);
  assert(planner, "planner request should be sent without auth or origin configuration");
}

async function testPlannerUsesStrictNonStreamingSchema() {
  const { captured } = await runWorker({
    prompt: "帮我优化模板",
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "可以。" },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  assert(planner, "planner request was not sent");
  assert.equal(planner.body.stream, false);
  assert.equal(planner.body.text.format.type, "json_schema");
  assert.equal(planner.body.text.format.strict, true);
  assert.equal(planner.body.text.format.schema.additionalProperties, false);
}

async function testReferenceStyleRequestUsesActionSchema() {
  const { captured, events } = await runWorker({
    prompt: "我希望改成这种风格",
    images: [
      {
        id: "reference",
        name: "reference.png",
        mimeType: "image/png",
        url: "https://example.com/reference.png",
      },
    ],
    output: [
      { intent: "action", confidence: "high", reason: "user wants the email changed" },
      {
        language: "zh-CN",
        intent: "answer",
        payload: {
          answer: "可以，我可以把当前邮件整体改成这种风格。",
          summary: null,
          confidence: null,
          decision: null,
          toolCallsJson: null,
          image: null,
        },
      },
    ],
  });

  const router = intentRouterRequest(captured);
  const planner = easyEmailPlannerRequest(captured);
  assert(router, "intent router request was not sent");
  assert(planner, "planner request was not sent");
  assert.equal(planner.body.text.format.name, "easy_email_action_response");
  const prompt = planner.body.input?.[0]?.content?.[0]?.text || "";
  assert.match(prompt, /Do not ask a decision question only because the request is broad/);
  assert.match(prompt, /make a best-effort edit/i);
  assert.deepEqual(planner.body.text.format.schema.properties.mode.enum, ["act", "clarify"]);
  assert.deepEqual(planner.body.text.format.schema.required, [
    "language",
    "mode",
    "summary",
    "confidence",
    "assumptions",
    "operations",
    "clarification",
  ]);
  assert.equal(
    events.some((event) => event.type === "easy_email_answer"),
    false,
    "action mode should not emit answer-only responses",
  );
  assert(
    events.some((event) => event.type === "decision_request"),
    "action mode answer fallback should ask for a decision",
  );
}

async function testLayoutReferenceUsesActionSchema() {
  const { captured } = await runWorker({
    prompt: "布局也改成那样",
    history: {
      messages: [
        {
          role: "user",
          attachments: [
            {
              id: "history-ref",
              type: "image",
              name: "reference.png",
              mimeType: "image/png",
              url: "https://example.com/reference.png",
            },
          ],
        },
      ],
    },
    output: [
      { intent: "action", confidence: "high", reason: "user wants the layout changed using reference context" },
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已按参考布局重写模板。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify(minimalPageTemplate),
          image: null,
        },
      },
    ],
  });

  const planner = easyEmailPlannerRequest(captured);
  const prompt = planner?.body?.input?.[0]?.content?.[0]?.text || "";
  assert.equal(planner?.body?.text?.format?.name, "easy_email_action_response");
  assert.match(prompt, /Do not ask a decision question only because the request is broad/);
  assert.match(prompt, /reference layout requests/);
  assert.match(prompt, /do not ask which layout direction to use/);
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.mode?.enum, [
    "act",
    "clarify",
  ]);
}

async function testQuestionUsesAskSchema() {
  const { captured, events } = await runWorker({
    prompt: "这是什么风格？",
    images: [
      {
        id: "reference",
        name: "reference.png",
        mimeType: "image/png",
        url: "https://example.com/reference.png",
      },
    ],
    output: [
      { intent: "ask", confidence: "high", reason: "user asks for analysis" },
      {
        language: "zh-CN",
        intent: "answer",
        payload: {
          answer: "这是现代活动邀请风格。",
          summary: null,
          confidence: null,
          decision: null,
          toolCallsJson: null,
          image: null,
        },
      },
    ],
  });

  const planner = easyEmailPlannerRequest(captured);
  assert(planner, "planner request was not sent");
  assert.equal(planner.body.text.format.name, "easy_email_ask_response");
  assert.deepEqual(planner.body.text.format.schema.properties.intent.enum, ["answer"]);
  assert(
    events.some((event) => event.type === "easy_email_answer"),
    "ask mode should emit an answer",
  );
}

async function testAmbiguousImageBecomesDecisionRequest() {
  const { captured, events } = await runWorker({
    output: {
      language: "zh-CN",
      intent: "image",
      payload: {
        action: "generate",
        prompt: "生成一张产品图",
        size: "auto",
        summary: "图片目标不明确。",
        confidence: "ambiguous",
        target: null,
        candidates: [
          {
            id: "hero",
            label: "Hero image",
            target: { id: "hero-image" },
            thumbnail: "https://example.com/hero.png",
          },
        ],
        imageIntent: "replace",
      },
    },
  });

  assert.equal(
    captured.some((item) => item.url.includes("/images/")),
    false,
    "ambiguous image target should not call image generation",
  );
  assert(
    events.some((event) => event.type === "decision_request" && event.payload?.kind === "target_block"),
    "ambiguous image target should ask the user to choose a block",
  );
}

async function testImagePromptRejectsTypeIndexAutoTarget() {
  const { captured } = await runWorker({
    prompt: "重新生成这张主视觉图",
    editorContext: {
      selected: null,
      images: [
        {
          id: "hero-image",
          type: "standard-image",
          title: "Hero image",
          width: 600,
          height: 320,
          src: "https://example.com/hero.png",
        },
      ],
    },
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "可以。" },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  const prompt = planner?.body?.input?.[0]?.content?.[0]?.text || "";
  assert.match(prompt, /Prefer exact id\/uid/);
  assert.match(prompt, /A screenshot or uploaded reference image is not an editor selection/);
  assert.match(prompt, /Do not use \{type,index\} as a high-confidence image replacement target/);
  assert.match(prompt, /set image\.confidence=ambiguous/);
}

async function testEmptyToolCallsBecomeDecisionRequest() {
  const { events } = await runWorker({
    prompt: "帮我优化模板",
    output: {
      language: "zh-CN",
      intent: "tool_calls",
      payload: {
        answer: null,
        summary: "已优化模板。",
        confidence: "high",
        decision: null,
        toolCallsJson: null,
        image: null,
      },
    },
  });

  assert(
    events.some((event) => event.type === "decision_request"),
    "empty toolCallsJson should not emit a completed tool_calls event",
  );
}

async function testPlaceholderTargetIsIgnored() {
  const { captured, events } = await runWorker({
    output: {
      language: "zh-CN",
      intent: "image",
      payload: {
        answer: null,
        summary: "已生成图片。",
        confidence: "high",
        decision: null,
        toolCallsJson: null,
        image: {
          action: "generate",
          prompt: "生成一张产品图",
          size: "auto",
          target: { selected: null, id: "...", uid: null, type: null, index: null },
          confidence: "high",
          candidates: [],
          imageIntent: "replace",
        },
      },
    },
  });

  const imageResult = events.find((event) => event.type === "image_result");
  assert(imageResult, "image_result was not emitted");
  assert.equal(imageResult.payload?.target, null);
  const imageRequest = captured.find((item) =>
    item.url.endsWith("/ai/run"),
  );
  assert(imageRequest, "image generation request was not sent");
  assert.equal(imageRequest.headers.authorization, "Bearer test-cf-token");
  assert.equal(imageRequest.headers["cf-aig-gateway-id"], "test-gateway");
  assert.equal(imageRequest.headers["cf-aig-authorization"], undefined);
  assert.equal(
    imageRequest.url,
    "https://gateway.ai.cloudflare.com/client/v4/accounts/test-account/ai/run",
  );
  assert.equal(imageRequest.body.model, "openai/gpt-image-1-mini");
  assert.equal(imageRequest.body.input.prompt, "生成一张产品图");
  assert.equal(imageRequest.body.input.quality, "medium");
}

async function testImageEditUsesResponsesImageGenerationToolWithMultipleReferences() {
  const { captured, events } = await runWorker({
    prompt: "由于版权问题，这张图片重新生成",
    images: [
      {
        id: "reference-1",
        name: "reference-1.png",
        mimeType: "image/png",
        url: "data:image/png;base64,aW1hZ2U=",
      },
      {
        id: "reference-2",
        name: "reference-2.png",
        mimeType: "image/png",
        url: "data:image/png;base64,aW1hZ2Uy",
      },
    ],
    output: {
      language: "zh-CN",
      intent: "image",
      payload: {
        answer: null,
        summary: "已重新生成图片。",
        confidence: "high",
        decision: null,
        toolCallsJson: null,
        image: {
          action: "edit",
          prompt: "重新生成一张相似风格的图片",
          size: "auto",
          target: { id: "hero-image" },
          confidence: "high",
          candidates: [],
          imageIntent: "attach",
        },
      },
    },
  });

  const imageRequest = captured.find((item) => item.url.endsWith("/ai/run"));
  assert(imageRequest, "image edit request was not sent");
  assert.equal(imageRequest.headers.authorization, "Bearer test-cf-token");
  assert.equal(imageRequest.headers["cf-aig-gateway-id"], "test-gateway");
  assert.equal(imageRequest.headers["cf-aig-authorization"], undefined);
  assert.equal(
    captured.some((item) =>
      item.url.endsWith("/responses") &&
      item.body?.tools?.some((tool: any) => tool?.type === "image_generation"),
    ),
    false,
    "image generation should not use the Responses image_generation tool",
  );
  assert.equal(imageRequest.body.model, "openai/gpt-image-1-mini");
  assert.equal(imageRequest.body.input.prompt, "重新生成一张相似风格的图片");
  assert.equal(imageRequest.body.input.quality, "medium");
  assert.deepEqual(imageRequest.body.input.images, [
    "data:image/png;base64,aW1hZ2U=",
    "data:image/png;base64,aW1hZ2Uy",
  ]);
  assert(
    events.some((event) => event.type === "image_result"),
    "image edit should emit an image result",
  );
}

function selectedImageFixture(input?: {
  src?: string;
  id?: string;
  type?: string;
  source?: "image" | "background";
  attributeKey?: string;
}) {
  const id = input?.id || "selected-image";
  const type = input?.type || "standard-image";
  const src = input?.src || "data:image/png;base64,c2VsZWN0ZWQtaW1hZ2U=";
  const attributeKey =
    input?.attributeKey || (input?.source === "background" ? "background-url" : "src");
  const source = input?.source || "image";
  const attributes =
    source === "background"
      ? {
          [attributeKey]: src,
          width: "367px",
          height: "332px",
        }
      : {
          src,
          width: "367px",
          height: "332px",
        };

  const template = {
    subject: "Selected image",
    content: {
      type: "page",
      data: {},
      attributes: {},
      children: [
        {
          type: "standard-section",
          data: {},
          attributes: {},
          children: [
            {
              type: "standard-column",
              data: {},
              attributes: {},
              children: [
                {
                  id,
                  type,
                  data: {},
                  attributes,
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  return {
    template,
    editorContext: {
      selected: {
        id,
        type,
        path: [0, 0, 0, 0],
        attributes,
      },
      images: [
        {
          id,
          type,
          path: [0, 0, 0, 0],
          title: "Image",
          src,
          source,
          attributeKey,
          width: 367,
          height: 332,
          index: 0,
        },
      ],
    },
  };
}

async function testSelectedImagePlannerImageIntentEmitsImageResult() {
  const fixture = selectedImageFixture();
  const { captured, events } = await runWorker({
    prompt: "Modify this image to match the current brand color.",
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "en",
        intent: "image",
        payload: {
          answer: null,
          summary: "Updated the selected image to match the current brand color direction.",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          image: {
            action: "edit",
            prompt: "Recolor the selected product lifestyle image with a refined pink tone.",
            size: "auto",
            target: { selected: true },
            confidence: "high",
            candidates: [],
            imageIntent: "replace",
          },
        },
      },
    ],
  });

  assert(
    events.some((event) => event.type === "image_result"),
    "selected image planner image intent should emit image_result",
  );
  assert(
    !events.some((event) => event.type === "easy_email_tool_calls"),
    "selected image planner image intent should not emit tool calls",
  );
  const imageRequest = captured.find((item) => item.url.endsWith("/ai/run"));
  assert(imageRequest, "selected image edit should call image generation");
  assert.equal(imageRequest.body.input.images[0], "data:image/png;base64,c2VsZWN0ZWQtaW1hZ2U=");
  assert.equal(imageRequest.body.input.size, "1024x1024");
}

async function testActionPlanImageOperationEmitsImageResult() {
  const fixture = selectedImageFixture();
  const { captured, events } = await runWorker({
    prompt: "当前的图片，改成粉色色调",
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "zh-CN",
        mode: "act",
        summary: "已更新选中的图片。",
        confidence: "high",
        assumptions: [],
        operations: [
          {
            type: "edit_image",
            target: { selected: true },
            key: null,
            value: null,
            text: null,
            attributes: null,
            prompt: "将选中的产品生活方式图片调整为粉色色调。",
            size: "auto",
            sourceUrl: null,
            referenceImages: [],
            imageIntent: "replace",
            position: null,
            parentTarget: null,
            block: null,
          },
        ],
        clarification: null,
      },
    ],
  });

  assert(
    events.some((event) => event.type === "image_result"),
    "edit_image operation should emit image_result",
  );
  const imageRequest = captured.find((item) => item.url.endsWith("/ai/run"));
  assert(imageRequest, "edit_image operation should call image generation");
  assert.equal(imageRequest.body.input.images[0], "data:image/png;base64,c2VsZWN0ZWQtaW1hZ2U=");
}

async function testSelectedImagePlannerToolCallsAreRespected() {
  const fixture = selectedImageFixture();
  const { captured, events } = await runWorker({
    prompt: "Make this selected image block feel a little softer.",
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "en",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "Softened the selected image block styling.",
          confidence: "high",
          decision: null,
          toolCallsJson: JSON.stringify([
            {
              name: "update_attribute",
              target: { selected: true },
              key: "border-radius",
              value: "12px",
            },
          ]),
          image: null,
        },
      },
    ],
  });

  assert(
    events.some((event) => event.type === "easy_email_tool_calls"),
    "selected image planner tool calls should be respected",
  );
  assert(
    !events.some((event) => event.type === "image_result"),
    "selected image planner tool calls should not be forced into image generation",
  );
  assert(
    !captured.some((item) => item.url.endsWith("/ai/run")),
    "selected image planner tool calls should not call image generation",
  );
}

async function testSelectedImageUrlReplacementKeepsPlannerToolCalls() {
  const targetUrl = "https://picsum.photos/seed/easy-email-ai-test/600/400";
  const wrongUrl = "https://cdn.shopify.com/s/files/1/0863/8971/9346/files/wrong_image.png";
  const fixture = selectedImageFixture({
    src: "https://example.com/original.png",
  });
  const { captured, events } = await runWorker({
    prompt: `Set the selected image src attribute to exactly ${targetUrl}. Do not generate a new image.`,
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "en",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "Updated the selected image URL.",
          confidence: "high",
          decision: null,
          toolCallsJson: JSON.stringify([
            {
              name: "update_attribute",
              target: { selected: true },
              key: "src",
              value: wrongUrl,
            },
          ]),
          image: null,
        },
      },
    ],
  });

  assert(
    events.some((event) => event.type === "easy_email_tool_calls"),
    "direct selected image URL replacement should emit tool calls",
  );
  assert(
    !events.some((event) => event.type === "image_result"),
    "direct selected image URL replacement should not generate an image",
  );
  assert(
    !captured.some((item) => item.url.endsWith("/ai/run")),
    "direct selected image URL replacement should not call image generation",
  );
  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.key, "src");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.value, targetUrl);
}

async function testSelectedImageWithUrlButNoSetVerbDoesNotOverride() {
  const fixture = selectedImageFixture({
    src: "https://example.com/original.png",
  });
  const referenceUrl = "https://example.com/style-reference.png";
  const { captured, events } = await runWorker({
    prompt: `I might use ${referenceUrl} later as a style reference.`,
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "en",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "Updated the selected image border radius.",
          confidence: "high",
          decision: null,
          toolCallsJson: JSON.stringify([
            {
              name: "update_attribute",
              target: { selected: true },
              key: "border-radius",
              value: "8px",
            },
          ]),
          image: null,
        },
      },
    ],
  });

  assert(
    events.some((event) => event.type === "easy_email_tool_calls"),
    "URL mention without set verb should not trigger deterministic src replacement",
  );
  assert(
    !captured.some((item) => item.url.endsWith("/ai/run")),
    "URL mention without set verb should not call image generation",
  );
  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.key, "border-radius");
}

async function testNoSelectedImageWithExplicitUrlDoesNotOverride() {
  const targetUrl = "https://picsum.photos/seed/no-selection/600/400";
  const { events } = await runWorker({
    prompt: `Set the selected image src attribute to exactly ${targetUrl}.`,
    template: minimalPageTemplate,
    editorContext: {
      selected: null,
      images: [],
    },
    output: [
      modeClassifierOutput("default"),
      {
        language: "en",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "No selected image target was available.",
          confidence: "ambiguous",
          decision: null,
          toolCallsJson: null,
          image: null,
        },
      },
    ],
  });

  assert(
    events.some((event) => event.type === "decision_request"),
    "explicit selected image URL without selected image should not be deterministically applied",
  );
}

async function testSelectedBackgroundImageUrlReplacement() {
  const targetUrl = "https://picsum.photos/seed/background/600/400";
  const wrongUrl = "https://cdn.shopify.com/s/files/1/0863/8971/9346/files/wrong_background.png";
  const fixture = selectedImageFixture({
    id: "selected-section",
    type: "standard-section",
    source: "background",
    attributeKey: "background-url",
    src: "https://example.com/original-background.png",
  });
  const { captured, events } = await runWorker({
    prompt: `Replace the selected image URL with exactly ${targetUrl}.`,
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "en",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "Updated the selected background image URL.",
          confidence: "high",
          decision: null,
          toolCallsJson: JSON.stringify([
            {
              name: "update_attribute",
              target: { selected: true },
              key: "background-url",
              value: wrongUrl,
            },
          ]),
          image: null,
        },
      },
    ],
  });

  assert(
    events.some((event) => event.type === "easy_email_tool_calls"),
    "selected background image URL replacement should emit tool calls",
  );
  assert(
    !captured.some((item) => item.url.endsWith("/ai/run")),
    "selected background image URL replacement should not call image generation",
  );
  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.key, "background-url");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.value, targetUrl);
}

async function testSelectedImagePlannerPromptIncludesRoutingContract() {
  const selectedSrc = "data:image/png;base64,c2VsZWN0ZWQtcHJvZHVjdA==";
  const fixture = selectedImageFixture({
    src: selectedSrc,
  });
  const { captured, events } = await runWorker({
    prompt: "当前的图片，改成粉色色调，匹配主题",
    template: fixture.template,
    editorContext: fixture.editorContext,
    output: [
      modeClassifierOutput("default"),
      {
        language: "zh-CN",
        intent: "image",
        payload: {
          answer: null,
          summary: "已更新选中的图片。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          image: {
            action: "edit",
            prompt: "将选中的产品生活方式图片调整为粉色色调，并匹配当前邮件主题。",
            size: "auto",
            target: { selected: true },
            confidence: "high",
            candidates: [],
            imageIntent: "replace",
          },
        },
      },
    ],
  });

  const planner = easyEmailPlannerRequest(captured);
  const prompt = planner?.body?.input?.[0]?.content?.[0]?.text || "";
  assert.match(prompt, /Current editor selection context/);
  assert.match(prompt, /Selection priority/);
  assert.match(prompt, /当前的图片/);
  assert.match(prompt, /data:image\/png;base64,c2VsZWN0ZWQtcHJvZHVjdA==/);
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.mode?.enum, [
    "act",
    "clarify",
  ]);
  assert(
    events.some((event) => event.type === "image_result"),
    "selected image planner contract fixture should emit image_result when planner returns image",
  );
  assert(
    !events.some((event) => event.type === "easy_email_tool_calls"),
    "selected image planner contract fixture should not emit tool calls when planner returns image",
  );
  const imageRequest = captured.find((item) => item.url.endsWith("/ai/run"));
  assert(imageRequest, "selected image planner contract fixture should call image generation");
  assert.equal(imageRequest.body.input.images[0], selectedSrc);
}

async function testActionPlanActModeEmitsToolCalls() {
  const { events } = await runWorker({
    prompt: "改成粉色主题",
    template: {
      subject: "Pink theme",
      content: {
        type: "page",
        children: [
          {
            id: "cta",
            type: "standard-button",
            data: {},
            attributes: { "background-color": "#000000" },
            children: [{ text: "Shop now" }],
          },
        ],
      },
    },
    editorContext: {
      selected: { id: "page", type: "page", path: [0], attributes: {} },
    },
    output: [
      modeClassifierOutput("default"),
      {
        language: "zh-CN",
        mode: "act",
        summary: "已将主题调整为粉色。",
        confidence: "high",
        assumptions: ["用户未指定精确色值，使用柔和粉色。"],
        operations: [
          {
            type: "update_attribute",
            target: { id: "cta" },
            key: "background-color",
            value: "#e94b9a",
          },
        ],
      },
    ],
  });

  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert(toolCallEvent, "act mode should emit easy_email_tool_calls");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.key, "background-color");
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.value, "#e94b9a");
  assert.equal(
    events.some((event) => event.type === "decision_request"),
    false,
    "act mode should not emit decision_request",
  );
}

async function testGenericActionClarificationRetriesIntoActMode() {
  const { captured, events } = await runWorker({
    prompt: "改成粉色主题",
    template: {
      subject: "Pink retry",
      content: {
        type: "page",
        children: [
          {
            id: "cta",
            type: "standard-button",
            data: {},
            attributes: { "background-color": "#000000" },
            children: [{ text: "Shop now" }],
          },
        ],
      },
    },
    editorContext: {
      selected: { id: "page", type: "page", path: [0], attributes: {} },
    },
    output: [
      modeClassifierOutput("default"),
      {
        language: "zh-CN",
        mode: "clarify",
        missingField: "style_direction",
        question: "Which direction should I use?",
        options: [
          { label: "More premium", value: "premium", type: "choice" },
          { label: "More conversion focused", value: "conversion", type: "choice" },
        ],
        reason: "Need a style direction.",
      },
      {
        language: "zh-CN",
        mode: "act",
        summary: "已将主题调整为粉色。",
        confidence: "high",
        assumptions: ["用户未指定精确色值，使用柔和粉色。"],
        operations: [
          {
            type: "update_attribute",
            target: { id: "cta" },
            key: "background-color",
            value: "#e94b9a",
          },
        ],
      },
    ],
  });

  const plannerRequests = captured.filter(
    (item) => item.body?.text?.format?.name === "easy_email_action_response",
  );
  assert.equal(plannerRequests.length, 2, "invalid generic clarification should retry once");
  assert.match(
    plannerRequests[1]?.body?.input?.[0]?.content?.[0]?.text || "",
    /previous action plan was rejected/i,
  );
  assert(
    events.some((event) => event.type === "easy_email_tool_calls"),
    "retry should emit tool calls",
  );
  assert.equal(
    events.some((event) => event.type === "decision_request"),
    false,
    "generic clarification should not be shown to the user",
  );
}

async function testTypedActionClarificationDoesNotUseGenericDefaults() {
  const { events } = await runWorker({
    prompt: "把链接换掉",
    template: {
      subject: "Link clarify",
      content: {
        type: "page",
        children: [
          {
            id: "cta",
            type: "standard-button",
            data: {},
            attributes: { href: "https://example.com" },
            children: [{ text: "Shop now" }],
          },
        ],
      },
    },
    output: [
      modeClassifierOutput("default"),
      {
        language: "zh-CN",
        mode: "clarify",
        summary: null,
        confidence: "low",
        assumptions: [],
        operations: [],
        clarification: {
          missingField: "link_url",
          question: "请提供新的链接地址。",
          options: [],
          reason: "需要新的 URL 才能更新链接。",
        },
      },
    ],
  });

  const decision = events.find((event) => event.type === "decision_request");
  assert(decision, "typed clarification should emit a decision_request");
  assert.equal(decision?.payload?.message, "请提供新的链接地址。");
  assert.deepEqual(decision?.payload?.choices, []);
}

async function testUnknownToolTargetBecomesDecisionRequest() {
  const { events } = await runWorker({
    prompt: "把主题改得更高级一点",
    output: {
      language: "zh-CN",
      intent: "tool_calls",
      payload: {
        answer: null,
        summary: "主题已优化。",
        confidence: "high",
        decision: null,
        toolCallsJson: JSON.stringify([
          {
            name: "update_text",
            target: { id: "subject" },
            text: "更高级的主题",
          },
        ]),
        image: null,
      },
    },
  });

  assert(
    events.some((event) => event.type === "decision_request"),
    "unknown tool target should ask for clarification before local apply",
  );
  assert.equal(
    events.some((event) => event.type === "easy_email_tool_calls"),
    false,
    "unknown tool target should not be sent to the frontend applier",
  );
}

async function testMobileStylePromptUsesMobileAttributeTool() {
  const { captured, events } = await runWorker({
    prompt: "将这里的字体移动端的时候改成12px",
    template: {
      subject: "Test",
      content: {
        type: "page",
        children: [
          {
            id: "headline",
            type: "standard-h1",
            data: {},
            attributes: { "font-size": "32px" },
            children: [{ text: "Welcome" }],
          },
        ],
      },
    },
    output: {
      language: "zh-CN",
      intent: "tool_calls",
      payload: {
        answer: null,
        summary: "已把该文字的移动端字号调整为 12px。",
        confidence: "high",
        decision: null,
        toolCallsJson: JSON.stringify([
          {
            name: "update_mobile_attribute",
            target: { id: "headline" },
            key: "font-size",
            value: "12px",
          },
        ]),
        image: null,
      },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  const prompt = planner?.body?.input?.[0]?.content?.[0]?.text || "";
  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert.match(prompt, /update_mobile_attribute/);
  assert.equal(toolCallEvent?.payload?.toolCalls?.[0]?.name, "update_mobile_attribute");
}

async function testPromptIncludesCommonEditingTools() {
  const { captured, events } = await runWorker({
    prompt: "隐藏移动端，把按钮链接改掉，并替换这个模块",
    template: {
      subject: "Test",
      content: {
        type: "page",
        children: [
          {
            id: "cta",
            type: "standard-button",
            data: {},
            attributes: { href: "" },
            children: [{ text: "Shop now" }],
          },
        ],
      },
    },
    output: {
      language: "zh-CN",
      intent: "tool_calls",
      payload: {
        answer: null,
        summary: "已更新按钮链接并调整显示规则。",
        confidence: "high",
        decision: null,
        toolCallsJson: JSON.stringify([
          {
            name: "update_attributes",
            target: { id: "cta" },
            attributes: { "font-size": "14px", "line-height": "1.4" },
          },
          {
            name: "set_visibility",
            target: { id: "cta" },
            desktop: true,
            mobile: false,
          },
          {
            name: "update_link",
            target: { id: "cta" },
            href: "https://example.com",
            blank: true,
          },
        ]),
        image: null,
      },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  const prompt = planner?.body?.input?.[0]?.content?.[0]?.text || "";
  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert.match(prompt, /update_attributes/);
  assert.match(prompt, /set_visibility/);
  assert.match(prompt, /replace_block/);
  assert.match(prompt, /update_link/);
  assert.match(prompt, /add_block_before/);
  assert.match(prompt, /compare price/);
  assert.match(prompt, /selected\.descendants contains multiple matching text nodes/);
  assert.deepEqual(
    toolCallEvent?.payload?.toolCalls?.map((toolCall: any) => toolCall.name),
    ["update_attributes", "set_visibility", "update_link"],
  );
}

async function testReferenceDesignPromptAllowsTemplateRewrite() {
  const { captured } = await runWorker({
    prompt: "参考设计图实现模板，pixel by pixel",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已按参考图重写模板。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify(minimalPageTemplate),
          image: null,
        },
      },
    ],
  });

  const planner = easyEmailPlannerRequest(captured);
  const text = planner?.body?.input?.[0]?.content?.[0]?.text || "";
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.intent?.enum, ["tool_calls"]);
  assert.equal(planner?.body?.text?.format?.schema?.properties?.payload?.properties?.templateJson?.type, "string");
  assert.match(text, /pixel-by-pixel/i);
  assert.match(text, /apply_template/);
  assert.match(text, /Do not ask a decision question/i);
}

async function testReferenceRewriteModeUsesClassifier() {
  const { captured } = await runWorker({
    prompt: "照这个样子把整封邮件做出来",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已按参考图重写模板。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify(minimalPageTemplate),
          image: null,
        },
      },
    ],
  });

  const classifier = captured
    .filter((item) => item.url.endsWith("/responses"))
    .find((item) => item.body?.text?.format?.name === "easy_email_intent_router_response");
  const planner = easyEmailPlannerRequest(captured);
  assert(classifier, "reference rewrite mode should be selected by classifier");
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.intent?.enum, ["tool_calls"]);
}

async function testReferenceImageCanStayInDefaultMode() {
  const { captured } = await runWorker({
    prompt: "根据这张图生成一张更有营销感的图片",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("default"),
      {
        language: "zh-CN",
        intent: "answer",
        payload: {
          answer: "可以，我会按这张图生成图片。",
          summary: null,
          confidence: null,
          decision: null,
          toolCallsJson: null,
          image: null,
        },
      },
    ],
  });

  const planner = easyEmailPlannerRequest(captured);
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.mode?.enum, [
    "act",
    "clarify",
  ]);
}

async function testReferenceDesignWithoutImageUsesDefaultMode() {
  const { captured } = await runWorker({
    prompt: "参考设计图实现模板，pixel by pixel",
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "请先上传参考图。" },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.mode?.enum, [
    "act",
    "clarify",
  ]);
}

async function testReferenceDesignUsesHistoryImage() {
  const { captured } = await runWorker({
    prompt: "参考设计图，重写 template",
    history: {
      messages: [
        {
          role: "user",
          attachments: [
            {
              id: "history-ref",
              type: "image",
              name: "reference.png",
              mimeType: "image/png",
              url: "https://example.com/reference.png",
            },
          ],
        },
      ],
    },
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已按历史参考图重写模板。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify(minimalPageTemplate),
          image: null,
        },
      },
    ],
  });

  const planner = easyEmailPlannerRequest(captured);
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.intent?.enum, ["tool_calls"]);
  assert(
    planner?.body?.input?.[0]?.content?.some(
      (item: any) => item.type === "input_image" && item.image_url === "https://example.com/reference.png",
    ),
    "history image attachment should be sent as an input image",
  );
}

async function testReferenceDesignIgnoresAssistantHistoryImage() {
  const { captured } = await runWorker({
    prompt: "参考设计图，重写 template",
    history: {
      messages: [
        {
          role: "assistant",
          attachments: [
            {
              id: "assistant-image",
              type: "image",
              name: "generated.png",
              mimeType: "image/png",
              url: "https://example.com/generated.png",
            },
          ],
        },
      ],
    },
    output: {
      language: "zh-CN",
      intent: "answer",
      payload: { answer: "请先上传参考图。" },
    },
  });

  const planner = easyEmailPlannerRequest(captured);
  assert.deepEqual(planner?.body?.text?.format?.schema?.properties?.mode?.enum, [
    "act",
    "clarify",
  ]);
  assert.equal(
    planner?.body?.input?.[0]?.content?.some((item: any) => item.type === "input_image"),
    false,
    "assistant image attachments should not be reused as reference images",
  );
}

async function testReferenceRewriteRejectsDecisionRequest() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "decision_request",
        payload: {
          answer: null,
          summary: null,
          confidence: null,
          decision: null,
          toolCallsJson: null,
          templateJson: null,
          image: null,
        },
      },
    ],
  });

  assert(events.some((event) => event.type === "error"));
  assert.equal(events.some((event) => event.type === "decision_request"), false);
}

async function testReferenceRewriteRejectsInvalidTemplate() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已重写。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify({ type: "section" }),
          image: null,
        },
      },
    ],
  });

  assert(events.some((event) => event.type === "error"));
}

async function testReferenceRewriteAcceptsFencedTemplateJsonString() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已按参考图重写模板。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: [
            "```json",
            JSON.stringify(minimalPageTemplate),
            "```",
          ].join("\n"),
          image: null,
        },
      },
    ],
  });

  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert(toolCallEvent, "fenced templateJson should still become an apply_template call");
  assert.equal(toolCallEvent.payload.toolCalls?.[0]?.name, "apply_template");
}

async function testReferenceRewriteReportsUnparseableTemplateJson() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已重写。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: "not json",
          image: null,
        },
      },
    ],
  });

  assert(
    events.some(
      (event) =>
        event.type === "error" &&
        event.payload?.message === "Reference rewrite templateJson was not parseable JSON",
    ),
  );
}

async function testReferenceRewriteAcceptsDoubleEncodedTemplateJsonString() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已按参考图重写模板。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify(JSON.stringify(minimalPageTemplate)),
          image: null,
        },
      },
    ],
  });

  const toolCallEvent = events.find((event) => event.type === "easy_email_tool_calls");
  assert(toolCallEvent, "double-encoded templateJson should still become an apply_template call");
  assert.equal(toolCallEvent.payload.toolCalls?.[0]?.name, "apply_template");
}

async function testReferenceRewriteReportsTruncatedOpenAiOutput() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output_text: "",
        output: [],
        usage: { input_tokens: 10, output_tokens: 16000, total_tokens: 16010 },
      },
    ],
  });

  assert(
    events.some(
      (event) =>
        event.type === "error" &&
        event.payload?.message === "AI response was truncated before template rewrite completed",
    ),
  );
}

async function testReferenceRewriteRejectsEmptyPageTemplate() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已重写。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify({ content: { type: "page", data: {}, attributes: {}, children: [] } }),
          image: null,
        },
      },
    ],
  });

  assert(
    events.some(
      (event) =>
        event.type === "error" &&
        event.payload?.message === "apply_template.template must include a non-empty page content element",
    ),
  );
}

async function testDefaultApplyTemplateIsValidated() {
  const { events } = await runWorker({
    prompt: "把整个模板重写一下",
    output: {
      language: "zh-CN",
      intent: "tool_calls",
      payload: {
        answer: null,
        summary: "已重写。",
        confidence: "high",
        decision: null,
        toolCallsJson: JSON.stringify([
          {
            name: "apply_template",
            template: { content: { type: "page", data: {}, attributes: {}, children: [] } },
          },
        ]),
        image: null,
      },
    },
  });

  assert(
    events.some(
      (event) =>
        event.type === "error" &&
        event.payload?.message === "apply_template.template must include a non-empty page content element",
    ),
  );
}

async function testApplyTemplateRejectsUnknownBlockType() {
  const { events } = await runWorker({
    prompt: "参考设计图，重写 template",
    images: [{ id: "ref", name: "reference.png", mimeType: "image/png", url: "data:image/png;base64,aW1hZ2U=" }],
    output: [
      modeClassifierOutput("reference_rewrite"),
      {
        language: "zh-CN",
        intent: "tool_calls",
        payload: {
          answer: null,
          summary: "已重写。",
          confidence: "high",
          decision: null,
          toolCallsJson: null,
          templateJson: JSON.stringify({
            content: {
              type: "page",
              data: {},
              attributes: {},
              children: [
                {
                  type: "made-up-block",
                  data: {},
                  attributes: {},
                  children: [],
                },
              ],
            },
          }),
          image: null,
        },
      },
    ],
  });

  assert(
    events.some(
      (event) =>
        event.type === "error" &&
        event.payload?.message === "Unknown Easy Email element type: made-up-block",
    ),
  );
}

async function main() {
  await testCloudflareGatewayUsesMinimalEnvironmentValues();
  await testCloudflareGatewayModelEnvironmentOverridesDefaults();
  await testMissingCloudflareGatewayTokenFailsFast();
  await testMissingCloudflareGatewayBaseUrlFailsFast();
  await testRouteDoesNotRequireApiBearerTokenOrAllowedOrigins();
  await testPlannerUsesStrictNonStreamingSchema();
  await testReferenceStyleRequestUsesActionSchema();
  await testLayoutReferenceUsesActionSchema();
  await testQuestionUsesAskSchema();
  await testAmbiguousImageBecomesDecisionRequest();
  await testImagePromptRejectsTypeIndexAutoTarget();
  await testEmptyToolCallsBecomeDecisionRequest();
  await testPlaceholderTargetIsIgnored();
  await testImageEditUsesResponsesImageGenerationToolWithMultipleReferences();
  await testSelectedImagePlannerImageIntentEmitsImageResult();
  await testActionPlanImageOperationEmitsImageResult();
  await testSelectedImagePlannerToolCallsAreRespected();
  await testSelectedImageUrlReplacementKeepsPlannerToolCalls();
  await testSelectedImageWithUrlButNoSetVerbDoesNotOverride();
  await testNoSelectedImageWithExplicitUrlDoesNotOverride();
  await testSelectedBackgroundImageUrlReplacement();
  await testSelectedImagePlannerPromptIncludesRoutingContract();
  await testActionPlanActModeEmitsToolCalls();
  await testGenericActionClarificationRetriesIntoActMode();
  await testTypedActionClarificationDoesNotUseGenericDefaults();
  await testUnknownToolTargetBecomesDecisionRequest();
  await testMobileStylePromptUsesMobileAttributeTool();
  await testPromptIncludesCommonEditingTools();
  await testReferenceDesignPromptAllowsTemplateRewrite();
  await testReferenceRewriteModeUsesClassifier();
  await testReferenceImageCanStayInDefaultMode();
  await testReferenceDesignWithoutImageUsesDefaultMode();
  await testReferenceDesignUsesHistoryImage();
  await testReferenceDesignIgnoresAssistantHistoryImage();
  await testReferenceRewriteRejectsDecisionRequest();
  await testReferenceRewriteRejectsInvalidTemplate();
  await testReferenceRewriteAcceptsFencedTemplateJsonString();
  await testReferenceRewriteReportsUnparseableTemplateJson();
  await testReferenceRewriteAcceptsDoubleEncodedTemplateJsonString();
  await testReferenceRewriteReportsTruncatedOpenAiOutput();
  await testReferenceRewriteRejectsEmptyPageTemplate();
  await testDefaultApplyTemplateIsValidated();
  await testApplyTemplateRejectsUnknownBlockType();
  console.log("easy-email worker tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
