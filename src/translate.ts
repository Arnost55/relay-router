/**
 * Translation between the Anthropic Messages wire format and OpenAI Chat
 * Completions. Kept dependency-free and defensive: unknown blocks are ignored
 * rather than throwing, so one odd message doesn't break a whole request.
 */

import {
  allocateServerFunctionName,
  collectClientToolNames,
  extractWebSearchTools,
  toOpenAIFunctionTool,
} from "./server-tools";

type Dict = Record<string, any>;

/**
 * Providers such as SubQ Savant via Vercel AI Gateway return encrypted
 * reasoning tokens (e.g. `rt1.prd1....`) in `message.reasoning` /
 * `delta.reasoning`. Those blobs are opaque and must not be shown as thinking
 * text. Detect them so callers can fall back to `reasoning_details` summaries.
 */
export function isEncryptedReasoningText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^rt\d+\.[a-z0-9]+\./i.test(trimmed)) return true;
  if (
    trimmed.length >= 64 &&
    !/\s/.test(trimmed) &&
    /^[A-Za-z0-9+/=_-]+$/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function reasoningDetailText(detail: unknown): string {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return "";
  }
  const record = detail as Dict;
  const type = typeof record.type === "string" ? record.type : "";
  if (type === "reasoning.encrypted") return "";
  if (type === "reasoning.summary" || type === "reasoning.text") {
    if (typeof record.summary === "string") return record.summary;
    if (typeof record.text === "string") return record.text;
    return "";
  }
  if (typeof record.summary === "string") return record.summary;
  if (typeof record.text === "string") return record.text;
  return "";
}

/**
 * Extract displayable reasoning from an OpenAI-compatible message or delta.
 * Structured `reasoning_details` summaries/text win; an encrypted flat
 * `reasoning`/`reasoning_content` blob is ignored rather than surfaced.
 */
export function extractOpenAIReasoningText(
  source: unknown,
  streaming = false,
): string {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return "";
  }
  const record = source as Dict;
  if (Array.isArray(record.reasoning_details)) {
    const parts = record.reasoning_details
      .map((detail: unknown) => reasoningDetailText(detail))
      .filter((part: string) => part.trim().length > 0);
    if (parts.length > 0) {
      return parts.join(streaming ? "" : "\n\n");
    }
  }
  const flat =
    typeof record.reasoning_content === "string"
      ? record.reasoning_content
      : typeof record.reasoning === "string"
        ? record.reasoning
        : "";
  if (!flat || isEncryptedReasoningText(flat)) return "";
  return flat;
}

/* -------------------------------------------------------------------------- */
/* Anthropic -> OpenAI                                                        */
/* -------------------------------------------------------------------------- */

function extractSystem(system: unknown): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && block.type === "text") {
          return block.text ?? "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function imageUrl(source: Dict | undefined): string | null {
  if (!source || typeof source !== "object") return null;
  if (source.type === "base64" && source.data) {
    const media = source.media_type || "image/png";
    return `data:${media};base64,${source.data}`;
  }
  if (source.type === "url" && source.url) return source.url;
  return null;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && block.type === "text") {
          return block.text ?? "";
        }
        if (block && typeof block === "object" && block.type === "image") {
          return "[image]";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

function documentPart(block: Dict): Dict {
  const source = block?.source ?? {};
  const title = typeof block?.title === "string" ? block.title : "";

  if (source.type === "text") {
    return {
      type: "text",
      text: (title ? title + "\n\n" : "") + (source.data ?? ""),
    };
  }
  if (source.type === "base64") {
    const media = source.media_type || "application/pdf";
    return {
      type: "file",
      file: {
        file_data: `data:${media};base64,${source.data}`,
        filename: title || "document.pdf",
      },
    };
  }
  if (source.type === "url" && source.url) {
    return { type: "file", file: { file_data: source.url } };
  }
  return { type: "text", text: "[document omitted: unsupported source]" };
}

export function mapToolChoice(choice: Dict | undefined): unknown {
  if (!choice || typeof choice !== "object") return undefined;
  switch (choice.type) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return choice.name
        ? { type: "function", function: { name: choice.name } }
        : "required";
    default:
      return undefined;
  }
}

function webSearchToolResultText(block: Dict): string {
  const content = block?.content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    if (
      content.type === "web_search_tool_result_error" ||
      typeof content.error_code === "string"
    ) {
      return `Web search error: ${content.error_code ?? "unavailable"}`;
    }
  }
  if (Array.isArray(content)) {
    const lines: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type !== "web_search_result" && !item.url && !item.title) continue;
      const title = typeof item.title === "string" && item.title ? item.title : "";
      const url = typeof item.url === "string" && item.url ? item.url : "";
      const label = title && url ? `${title} — ${url}` : title || url || "result";
      lines.push(`${lines.length + 1}. ${label}`);
    }
    if (lines.length) return `Web search results:\n${lines.join("\n")}`;
    return "Web search results: none";
  }
  if (typeof content === "string" && content) {
    return `Web search results:\n${content}`;
  }
  return "";
}

function assistantMessage(blocks: Dict[]): Dict | null {
  let text = "";
  const toolCalls: Dict[] = [];
  const reasoningParts: string[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "thinking") {
      if (typeof block.thinking === "string" && block.thinking.length > 0) {
        reasoningParts.push(block.thinking);
      }
    } else if (block.type === "text") {
      if (block.text) text += (text ? "\n" : "") + block.text;
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    } else if (block.type === "web_search_tool_result") {
      // Server tool execution is not replayed as OpenAI tool_calls: there is
      // no matching tool message, so fold the results into assistant text.
      const rendered = webSearchToolResultText(block);
      if (rendered) text += (text ? "\n" : "") + rendered;
    }
    // `server_tool_use` blocks are skipped: they are server-side executions
    // with no client tool result message in the replayed conversation.
  }

  const reasoning = reasoningParts.join("\n\n");
  if (!text && toolCalls.length === 0 && !reasoning) {
    return { role: "assistant", content: "" };
  }
  const message: Dict = {
    role: "assistant",
    content: text || (toolCalls.length ? null : ""),
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return message;
}

function userMessages(role: string, blocks: Dict[]): Dict[] {
  const out: Dict[] = [];
  const parts: Dict[] = [];
  const toolMessages: Dict[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text ?? "" });
    } else if (block.type === "image") {
      const url = imageUrl(block.source);
      if (url) parts.push({ type: "image_url", image_url: { url } });
    } else if (block.type === "tool_result") {
      const text = toolResultText(block.content);
      toolMessages.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content: block.is_error ? `Error: ${text}` : text,
      });
    } else if (block.type === "document") {
      parts.push(documentPart(block));
    }
  }

  // OpenAI requires tool results to appear as `tool` role messages.
  out.push(...toolMessages);

  if (parts.length) {
    const onlyText = parts.every((p) => p.type === "text");
    out.push({
      role,
      content: onlyText ? parts.map((p) => p.text).join("\n") : parts,
    });
  } else if (toolMessages.length === 0) {
    out.push({ role, content: "" });
  }

  return out;
}

/** Map Anthropic `thinking` to an OpenAI reasoning hint for known families only. */
function applyThinkingHint(body: Dict, payload: Dict, upstreamModel?: string): void {
  const type = body.thinking?.type;
  if (type !== "enabled" && type !== "adaptive") return;
  const model = `${body.model ?? ""} ${upstreamModel ?? ""}`;
  if (!/reason|thinking|qwq|r1|z1|beam|reflection/i.test(model)) return;
  const budget = Number(body.thinking.budget_tokens ?? 0);
  payload.reasoning_effort =
    budget > 0 && budget <= 2048
      ? "low"
      : budget > 2048 && budget <= 8192
        ? "medium"
        : "high";
}

export interface AnthropicToOpenAIOptions {
  /** Emit synthetic OpenAI function tools for Anthropic web_search server tools. */
  serverTools?: boolean;
  /** Resolved upstream model ID (gateway aliases may hide the model family). */
  upstreamModel?: string;
}

export function anthropicToOpenAI(
  body: Dict,
  options: AnthropicToOpenAIOptions = {},
): Dict {
  const messages: Dict[] = [];

  const systemText = extractSystem(body.system);
  if (systemText) messages.push({ role: "system", content: systemText });

  for (const message of body.messages ?? []) {
    if (!message || typeof message !== "object") continue;
    const rawRole = message.role;
    if (typeof message.content === "string") {
      const role = rawRole === "developer" ? "system" : rawRole;
      messages.push({ role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) {
      const role = rawRole === "developer" ? "system" : rawRole;
      messages.push({ role, content: String(message.content ?? "") });
      continue;
    }

    if (rawRole === "assistant") {
      const msg = assistantMessage(message.content);
      if (msg) messages.push(msg);
      continue;
    }

    // `developer` and `system` roles arriving with block content collapse to a
    // single system string. Anything else is treated as a user turn.
    if (rawRole === "developer" || rawRole === "system") {
      const text = message.content
        .map((b: Dict) => (b?.type === "text" ? b.text ?? "" : ""))
        .filter(Boolean)
        .join("\n");
      if (text) messages.push({ role: "system", content: text });
      continue;
    }

    messages.push(...userMessages("user", message.content));
  }

  const payload: Dict = { messages };

  if (body.max_tokens != null) payload.max_tokens = body.max_tokens;
  if (body.temperature != null) payload.temperature = body.temperature;
  if (body.top_p != null) payload.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    payload.stop = body.stop_sequences;
  }
  if (body.stream) {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
  }

  if (Array.isArray(body.tools) && body.tools.length) {
    const clientTools = body.tools.filter((tool: Dict) => {
      if (!tool || typeof tool !== "object") return false;
      if (typeof tool.input_schema === "object" && tool.input_schema) return true;
      return tool.type === "custom";
    });
    const webTools =
      options.serverTools === false ? [] : extractWebSearchTools(body);
    if (clientTools.length || webTools.length) {
      const taken = collectClientToolNames(body);
      const serverFunctionNames: string[] = [];
      for (const tool of webTools) {
        serverFunctionNames.push(allocateServerFunctionName(tool, taken));
      }
      payload.tools = [
        ...clientTools.map((tool: Dict) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.input_schema ?? { type: "object", properties: {} },
          },
        })),
        ...webTools.map((tool, index) =>
          toOpenAIFunctionTool(tool, serverFunctionNames[index]),
        ),
      ];
      let choice = mapToolChoice(body.tool_choice);
      if (body.tool_choice?.type === "tool" && typeof body.tool_choice.name === "string") {
        const target = body.tool_choice.name;
        const isClient = clientTools.some((tool: Dict) => tool?.name === target);
        if (!isClient) {
          const serverIndex = webTools.findIndex((tool) => tool.name === target);
          if (serverIndex >= 0) {
            choice = {
              type: "function",
              function: { name: serverFunctionNames[serverIndex]! },
            };
          } else if (
            extractWebSearchTools(body).some((tool) => tool.name === target)
          ) {
            choice = undefined;
          }
        }
      }
      if (choice !== undefined) payload.tool_choice = choice;
    }
    if (body.tool_choice?.disable_parallel_tool_use === true) {
      payload.parallel_tool_calls = false;
    }
  }

  // Anthropic-only extensions (e.g. `safeguards`, including unknown nested
  // keys) are accepted but never copied to the OpenAI payload. Server-side
  // safeguard execution requires a native Anthropic upstream; the native path
  // forwards the request and response contract unchanged.
  applyThinkingHint(body, payload, options.upstreamModel);

  return payload;
}

/* -------------------------------------------------------------------------- */
/* OpenAI -> Anthropic                                                        */
/* -------------------------------------------------------------------------- */

export function mapStopReason(
  finishReason: string | null | undefined,
  hadToolUse = false,
): string {
  if (hadToolUse) return "tool_use";
  switch (finishReason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "refusal";
    case "stop":
    default:
      return "end_turn";
  }
}

function safeParseArgs(raw: unknown): unknown {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function reasoningText(message: Dict): string {
  return extractOpenAIReasoningText(message, false);
}

export function openAIToAnthropic(json: Dict, modelSlug: string): Dict {
  const choice = json?.choices?.[0];
  const message = choice?.message ?? {};
  const content: Dict[] = [];

  const reasoning = reasoningText(message);
  if (reasoning) {
    content.push({ type: "thinking", thinking: reasoning, signature: "" });
  }

  const text = typeof message.content === "string" ? message.content : "";
  if (text) content.push({ type: "text", text });

  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const call of toolCalls) {
    const fn = call?.function ?? {};
    content.push({
      type: "tool_use",
      id: call?.id || `toolu_${crypto.randomUUID().replace(/-/g, "")}`,
      name: fn.name || "tool",
      input: safeParseArgs(fn.arguments),
    });
  }

  if (content.length === 0) content.push({ type: "text", text: "" });

  const usage = json?.usage ?? {};
  return {
    id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    model: modelSlug,
    content,
    stop_reason: mapStopReason(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
    },
  };
}
