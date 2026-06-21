import { readFile } from "node:fs/promises";

const baseUrl = process.env.AI_PROXY_BASE_URL || "https://ai-proxy.canhua-mao.workers.dev";
const templatePath = process.env.AI_PROXY_TEMPLATE || "";
const prompt =
  process.env.AI_PROXY_PROMPT ||
  "我的官网是 https://www.easyemail.pro/，参考这个模板，修改成我的官网的内容";
const timeoutMs = Number(process.env.AI_PROXY_TIMEOUT_MS || 3 * 60 * 1000);
const sessionId = process.env.AI_PROXY_SESSION_ID || `api_smoke_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const startedAt = Date.now();

function elapsed() {
  return `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
}

function log(message) {
  console.log(`[${elapsed()}] ${message}`);
}

function truncate(text, length = 240) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > length ? `${value.slice(0, length)}...` : value;
}

function apiUrl(path) {
  return new URL(path, baseUrl);
}

function parseSseEvents(buffer) {
  const parts = buffer.split(/\n\n|\r\n\r\n/);
  const rest = parts.pop() || "";
  const events = [];
  for (const part of parts) {
    const lines = part.split(/\r?\n/);
    let eventName = "message";
    let data = "";
    for (const line of lines) {
      if (line.startsWith("event:")) eventName = line.slice("event:".length).trim();
      if (line.startsWith("data:")) data += line.slice("data:".length).trimStart();
    }
    if (!data) continue;
    try {
      events.push({ name: eventName, event: JSON.parse(data) });
    } catch {
      events.push({ name: eventName, event: { raw: data } });
    }
  }
  return { events, rest };
}

async function main() {
  const template = templatePath
    ? JSON.parse(await readFile(templatePath, "utf8"))
    : {
        subject: "AI Proxy Smoke Test",
        content: {
          type: "page",
          data: { breakpoint: "480px" },
          attributes: {
            width: "600px",
            "background-color": "#f5f5f5",
          },
          children: [
            {
              id: "section-1",
              type: "standard-section",
              data: {},
              attributes: {
                "background-color": "#ffffff",
                "padding-top": "24px",
                "padding-right": "24px",
                "padding-bottom": "24px",
                "padding-left": "24px",
              },
              children: [
                {
                  id: "column-1",
                  type: "standard-column",
                  data: {},
                  attributes: { width: "100%" },
                  children: [
                    {
                      id: "text-1",
                      type: "standard-paragraph",
                      data: {},
                      attributes: {
                        color: "#111111",
                        "font-size": "16px",
                        "line-height": "24px",
                        "padding-top": "0px",
                        "padding-right": "0px",
                        "padding-bottom": "0px",
                        "padding-left": "0px",
                      },
                      children: [{ text: "Hello from Easy Email Pro." }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`SSE timeout after ${timeoutMs}ms`)), timeoutMs);

  log(`baseUrl: ${baseUrl}`);
  log(`sessionId: ${sessionId}`);
  log(`template: ${templatePath || "inline minimal template"}`);
  log(`prompt: ${prompt}`);
  log("POST /v1/easy-email/respond-stream -> connect");

  const response = await fetch(apiUrl("/v1/easy-email/respond-stream"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    signal: controller.signal,
    body: JSON.stringify({
      sessionId,
      prompt: { text: prompt },
      template,
    }),
  });

  log(`POST /v1/easy-email/respond-stream -> ${response.status}`);
  if (!response.ok || !response.body) {
    clearTimeout(timer);
    throw new Error(`respond-stream failed ${response.status}: ${await response.text()}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalStatus = null;
  let result = null;
  let answer = null;
  let toolCalls = null;
  let decisionRequest = null;
  let imageResult = null;
  let usage = null;

  try {
    while (!finalStatus) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseEvents(buffer);
      buffer = parsed.rest;

      for (const item of parsed.events) {
        if (item.name === "input") log(`activity: ${item.event.payload?.text || ""}`);
        if (item.name === "usage") {
          usage = item.event.payload;
          log(`usage: ${JSON.stringify(usage)}`);
        }
        if (item.name === "sources") {
          log(`sources: ${JSON.stringify(item.event.payload?.sources || [])}`);
        }
        if (item.name === "easy_email_tool_calls") {
          toolCalls = item.event.payload;
          log(`toolCalls: ${Array.isArray(toolCalls?.toolCalls) ? toolCalls.toolCalls.length : 0}`);
          log(`summary: ${truncate(toolCalls?.summary || "")}`);
        }
        if (item.name === "easy_email_result") {
          result = item.event.payload;
          log(`result: valid=${result.valid} summary=${truncate(result.summary || "")}`);
        }
        if (item.name === "easy_email_answer") {
          answer = item.event.payload;
          log(`answer: ${truncate(answer.answer)}`);
        }
        if (item.name === "decision_request") {
          decisionRequest = item.event.payload;
          log(`decision: ${truncate(decisionRequest.message || decisionRequest.title || "")}`);
        }
        if (item.name === "image_result") {
          imageResult = item.event.payload;
          log(`imageResult: images=${Array.isArray(imageResult.images) ? imageResult.images.length : 0}`);
          log(`summary: ${truncate(imageResult.summary || "")}`);
        }
        if (item.name === "error") {
          log(`error: ${item.event.payload?.message || "unknown"}`);
        }
        if (item.name === "status") {
          const status = item.event.payload?.status;
          if (status) log(`status: ${status}`);
          if (status === "FINISHED" || status === "ERROR") {
            finalStatus = status;
          }
        }
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }

  if (finalStatus !== "FINISHED") {
    throw new Error(`worker stream did not finish successfully: ${finalStatus || "unknown"}`);
  }
  if (!result && !toolCalls && !answer && !decisionRequest && !imageResult) {
    throw new Error("worker stream did not return an Easy Email payload");
  }

  log("ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
