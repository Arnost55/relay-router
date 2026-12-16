/**
 * OpenAI Chat Completions <-> Anthropic Messages translation.
 *
 * Pure, dependency-free and defensive: malformed or unknown fields are dropped
 * instead of throwing so a single odd message cannot fail the whole request.
 */

import {
  extractOpenAIReasoningText,
  isEncryptedReasoningText,
} from "./translate";

type Dict = Record<string, any>;

type Role = "user" | "assistant";

function newToolUseId(): string {
  return `toolu_${crypto.randomUUID().replace(/-/g, "")}`;
}

function newToolCallId(): string {
  return `call_${crypto.randomUUID().replace(/-/g, "")}`;
}

function isObj(value: unknown): value is Dict {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/* -------------------------------------------------------------------------- */
/* OpenAI -> Anthropic                                                        */
/* -------------------------------------------------------------------------- */

function parseArguments(raw: unknown): unknown {
  if (isObj(raw)) return raw;
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** Join textual content (string or content-part array) into a single string. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isObj(part) && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return String(content);
}

function imagePart(url: unknown): Dict | null {
  if (typeof url !== "string" || !url) return null;
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(url);
  if (match) {
    if (!match[2]) return null;
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: match[1] || "image/png",
        data: match[3] ?? "",
      },
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: "image", source: { type: "url", url } };
  }
  return null;
}

function userBlocks(content: unknown): Dict[] {
  const blocks: Dict[] = [];
  if (typeof content === "string") {
    if (content) blocks.push({ type: "text", text: content });
    return blocks;
  }
  if (!Array.isArray(content)) {
    const text = textOf(content);
    if (text) blocks.push({ type: "text", text });
    return blocks;
  }
  for (const part of content) {
    if (typeof part === "string") {
      if (part) blocks.push({ type: "text", text: part });
      continue;
    }
    if (!isObj(part)) continue;
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const block = imagePart(url);
      if (block) blocks.push(block);
    }
  }
  return blocks;
}

function assistantReasoning(message: Dict): string {
  return extractOpenAIReasoningText(message, false);
}

function assistantBlocks(message: Dict): Dict[] {
  const blocks: Dict[] = [];
  const reasoning = assistantReasoning(message);
  if (reasoning) {
    blocks.push({ type: "thinking", thinking: reasoning, signature: "" });
  }
  if (typeof message.content === "string") {
    if (message.content) blocks.push({ type: "text", text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!isObj(part)) continue;
      if ((part.type === "text" || part.type === "output_text") && typeof part.text === "string") {
        if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
      }
    }
  } else if (message.content != null) {
    const text = textOf(message.content);
    if (text) blocks.push({ type: "text", text });
  }

  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const call of calls) {
    if (!isObj(call)) continue;
    const fn = isObj(call.function) ? call.function : call;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (!name) continue;
    blocks.push({
      type: "tool_use",
      id: typeof call.id === "string" && call.id ? call.id : newToolUseId(),
      name,
      input: parseArguments(fn.arguments ?? fn.input),
    });
  }

  if (isObj(message.function_call)) {
    const name = message.function_call.name;
    if (typeof name === "string" && name) {
      blocks.push({
        type: "tool_use",
        id: newToolUseId(),
        name,
        input: parseArguments(message.function_call.arguments),
      });
    }
  }

  return blocks;
}

function mapTools(tools: unknown): Dict[] {
  if (!Array.isArray(tools)) return [];
  const out: Dict[] = [];
  for (const tool of tools) {
    if (!isObj(tool)) continue;
    const fn = isObj(tool.function) ? tool.function : tool;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (!name) continue;
    const schema = isObj(fn.parameters)
      ? fn.parameters
      : isObj(fn.input_schema)
        ? fn.input_schema
        : { type: "object", properties: {} };
    const mapped: Dict = { name, input_schema: schema };
    if (typeof fn.description === "string") mapped.description = fn.description;
    out.push(mapped);
  }
  return out;
}

function mapToolChoice(choice: unknown): Dict | null {
  if (typeof choice === "string") {
    if (choice === "auto") return { type: "auto" };
    if (choice === "required" || choice === "any") return { type: "any" };
    if (choice === "none") return { type: "none" };
    return null;
  }
  if (!isObj(choice)) return null;
  if (choice.type === "function") {
    const name = isObj(choice.function) ? choice.function.name : undefined;
    if (typeof name === "string" && name) return { type: "tool", name };
    return { type: "any" };
  }
  if (choice.type === "tool" && typeof choice.name === "string" && choice.name) {
    return { type: "tool", name: choice.name };
  }
  if (choice.type === "auto" || choice.type === "any" || choice.type === "none") {
    return { type: choice.type };
  }
  return null;
}

function stopSequences(stop: unknown): string[] {
  if (typeof stop === "string") return stop ? [stop] : [];
  if (!Array.isArray(stop)) return [];
  return stop.filter((value): value is string => typeof value === "string" && !!value);
}

export function openaiToAnthropicRequest(body: any): any {
  const source: Dict = isObj(body) ? body : {};
  const systemParts: string[] = [];
  const messages: Dict[] = [];

  const rawMessages = Array.isArray(source.messages) ? source.messages : [];
  for (const message of rawMessages) {
    if (!isObj(message)) continue;
    const role = typeof message.role === "string" ? message.role : "";

    if (role === "system" || role === "developer") {
      const text = textOf(message.content);
      if (text) systemParts.push(text);
      continue;
    }

    if (role === "assistant") {
      const blocks = assistantBlocks(message);
      if (blocks.length) {
        messages.push({ role: "assistant", content: blocks });
      }
      continue;
    }

    if (role === "tool") {
      const block: Dict = {
        type: "tool_result",
        tool_use_id: String(message.tool_call_id ?? message.tool_use_id ?? ""),
        content: textOf(message.content),
      };
      if (message.is_error === true) block.is_error = true;
      messages.push({ role: "user", content: [block] });
      continue;
    }

    const blocks = userBlocks(message.content);
    const target: Role = "user";
    messages.push({
      role: target,
      content: blocks.length ? blocks : [{ type: "text", text: "(empty message)" }],
    });
  }

  const out: Dict = {
    model: typeof source.model === "string" ? source.model : "",
    messages,
  };

  if (systemParts.length) out.system = systemParts.join("\n");

  if (typeof source.max_tokens === "number") out.max_tokens = source.max_tokens;
  else if (typeof source.max_completion_tokens === "number") {
    out.max_tokens = source.max_completion_tokens;
  } else {
    out.max_tokens = 4096;
  }
  if (typeof source.temperature === "number") out.temperature = source.temperature;
  if (typeof source.top_p === "number") out.top_p = source.top_p;

  const stop = stopSequences(source.stop);
  if (stop.length) out.stop_sequences = stop;

  if (typeof source.stream === "boolean") out.stream = source.stream;

  const tools = mapTools(source.tools);
  if (tools.length) out.tools = tools;

  const toolChoice = mapToolChoice(source.tool_choice);
  if (toolChoice) out.tool_choice = toolChoice;

  return out;
}

/* -------------------------------------------------------------------------- */
/* Anthropic -> OpenAI                                                        */
/* -------------------------------------------------------------------------- */

function openAIFinishReason(stopReason: unknown, hadToolUse = false): string {
  if (hadToolUse) return "tool_calls";
  switch (stopReason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
    default:
      return "stop";
  }
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function anthropicToOpenAIChat(message: any, model: string): any {
  const source: Dict = isObj(message) ? message : {};
  const blocks = Array.isArray(source.content) ? source.content : [];

  const texts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: Dict[] = [];

  for (const block of blocks) {
    if (!isObj(block)) continue;
    if (block.type === "thinking") {
      if (
        typeof block.thinking === "string" &&
        block.thinking.length > 0 &&
        !isEncryptedReasoningText(block.thinking)
      ) {
        reasoningParts.push(block.thinking);
      }
    } else if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: typeof block.id === "string" && block.id ? block.id : newToolCallId(),
        type: "function",
        function: {
          name: typeof block.name === "string" && block.name ? block.name : "tool",
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const text = texts.join("\n");
  const reasoning = reasoningParts.join("\n\n");
  const choiceMessage: Dict = {
    role: "assistant",
    content: toolCalls.length && !text ? null : text,
  };
  if (reasoning) choiceMessage.reasoning_content = reasoning;
  if (toolCalls.length) choiceMessage.tool_calls = toolCalls;

  const promptTokens = count(source.usage?.input_tokens);
  const completionTokens = count(source.usage?.output_tokens);

  return {
    id: typeof source.id === "string" && source.id
      ? source.id
      : `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: choiceMessage,
        finish_reason: openAIFinishReason(source.stop_reason, toolCalls.length > 0),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Anthropic SSE -> OpenAI SSE                                                */
/* -------------------------------------------------------------------------- */

export interface OpenAIStreamState {
  id: string;
  created: number;
  model: string;
  roleSent: boolean;
  finishSent: boolean;
  done: boolean;
  toolIndexByBlock: Record<number, number>;
  nextToolIndex: number;
  promptTokens: number;
  completionTokens: number;
}

export function createOpenAIStreamState(model: string): OpenAIStreamState {
  return {
    id: `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`,
    created: Math.floor(Date.now() / 1000),
    model,
    roleSent: false,
    finishSent: false,
    done: false,
    toolIndexByBlock: {},
    nextToolIndex: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
}

function chunkFrame(
  state: OpenAIStreamState,
  delta: Dict,
  finishReason: string | null = null,
  usage?: Dict,
): string {
  const frame: Dict = {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) frame.usage = usage;
  return `data: ${JSON.stringify(frame)}\n\n`;
}

export function anthropicSseToOpenAIChunks(
  event: string,
  data: any,
  state: OpenAIStreamState,
): string[] {
  if (!state) return [];
  const payload: Dict = isObj(data) ? data : {};
  const type = typeof payload.type === "string" ? payload.type : event;
  const out: string[] = [];

  switch (type) {
    case "message_start": {
      const message = isObj(payload.message) ? payload.message : {};
      if (typeof message.id === "string" && message.id) state.id = message.id;
      const usage = isObj(message.usage) ? message.usage : {};
      if (typeof usage.input_tokens === "number") state.promptTokens = usage.input_tokens;
      if (typeof usage.output_tokens === "number") {
        state.completionTokens = usage.output_tokens;
      }
      if (!state.roleSent) {
        state.roleSent = true;
        out.push(
          chunkFrame(state, { role: "assistant", content: "" }, null, {
            prompt_tokens: state.promptTokens,
            completion_tokens: state.completionTokens,
            total_tokens: state.promptTokens + state.completionTokens,
          }),
        );
      }
      break;
    }

    case "content_block_start": {
      const block = isObj(payload.content_block) ? payload.content_block : {};
      if (block.type === "tool_use") {
        const blockIndex = typeof payload.index === "number" ? payload.index : state.nextToolIndex;
        const toolIndex = state.nextToolIndex++;
        state.toolIndexByBlock[blockIndex] = toolIndex;
        out.push(
          chunkFrame(state, {
            tool_calls: [
              {
                index: toolIndex,
                id: typeof block.id === "string" && block.id ? block.id : newToolCallId(),
                type: "function",
                function: {
                  name: typeof block.name === "string" && block.name ? block.name : "tool",
                  arguments: "",
                },
              },
            ],
          }),
        );
      }
      break;
    }

    case "content_block_delta": {
      const delta = isObj(payload.delta) ? payload.delta : {};
      if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
        out.push(chunkFrame(state, { content: delta.text }));
      } else if (
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string" &&
        delta.thinking &&
        !isEncryptedReasoningText(delta.thinking)
      ) {
        out.push(chunkFrame(state, { reasoning_content: delta.thinking }));
      } else if (delta.type === "input_json_delta") {
        const blockIndex = typeof payload.index === "number" ? payload.index : 0;
        const toolIndex = state.toolIndexByBlock[blockIndex];
        if (toolIndex !== undefined) {
          out.push(
            chunkFrame(state, {
              tool_calls: [
                {
                  index: toolIndex,
                  function: {
                    arguments:
                      typeof delta.partial_json === "string" ? delta.partial_json : "",
                  },
                },
              ],
            }),
          );
        }
      }
      break;
    }

    case "content_block_stop":
    case "ping":
      break;

    case "message_delta": {
      const stopReason = isObj(payload.delta) ? payload.delta.stop_reason : undefined;
      const usage = isObj(payload.usage) ? payload.usage : {};
      if (typeof usage.output_tokens === "number") {
        state.completionTokens = usage.output_tokens;
      }
      if (typeof usage.input_tokens === "number") state.promptTokens = usage.input_tokens;
      state.finishSent = true;
      out.push(
        chunkFrame(state, {}, openAIFinishReason(stopReason, state.nextToolIndex > 0), {
          prompt_tokens: state.promptTokens,
          completion_tokens: state.completionTokens,
          total_tokens: state.promptTokens + state.completionTokens,
        }),
      );
      break;
    }

    case "message_stop":
      state.done = true;
      break;

    case "error": {
      const error = isObj(payload.error) ? payload.error : {};
      state.done = true;
      out.push(
        `data: ${JSON.stringify({
          error: {
            message:
              typeof error.message === "string" ? error.message : "upstream stream error",
            type: typeof error.type === "string" ? error.type : "api_error",
            code: typeof error.type === "string" ? error.type : "api_error",
          },
        })}\n\n`,
      );
      break;
    }

    default:
      break;
  }

  return out;
}
