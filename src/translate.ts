/**
 * Translation between the Anthropic Messages wire format and OpenAI Chat
 * Completions. Kept dependency-free and defensive: unknown blocks are ignored
 * rather than throwing, so one odd message doesn't break a whole request.
 */

type Dict = Record<string, any>;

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

function assistantMessage(blocks: Dict[]): Dict | null {
  let text = "";
  const toolCalls: Dict[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      text += (text ? "\n" : "") + (block.text ?? "");
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  if (!text && toolCalls.length === 0) {
    return { role: "assistant", content: "" };
  }
  const message: Dict = {
    role: "assistant",
    content: text || null,
  };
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
function applyThinkingHint(body: Dict, payload: Dict): void {
  if (body.thinking?.type !== "enabled") return;
  const model = String(body.model ?? "");
  if (!/reason|thinking|qwq|r1|z1/i.test(model)) return;
  const budget = Number(body.thinking.budget_tokens ?? 0);
  payload.reasoning_effort =
    budget > 0 && budget <= 2048
      ? "low"
      : budget > 2048 && budget <= 8192
        ? "medium"
        : "high";
}

export function anthropicToOpenAI(body: Dict): Dict {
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
    if (clientTools.length) {
      payload.tools = clientTools.map((tool: Dict) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema ?? { type: "object", properties: {} },
        },
      }));
      const choice = mapToolChoice(body.tool_choice);
      if (choice !== undefined) payload.tool_choice = choice;
    }
    if (body.tool_choice?.disable_parallel_tool_use === true) {
      payload.parallel_tool_calls = false;
    }
  }

  applyThinkingHint(body, payload);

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
  if (typeof message?.reasoning_content === "string") return message.reasoning_content;
  if (typeof message?.reasoning === "string") return message.reasoning;
  return "";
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
