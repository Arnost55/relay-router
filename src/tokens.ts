type Dict = Record<string, any>;

/**
 * Rough, dependency-free token estimator. ~4 characters per token plus a small
 * per-message overhead. Computed numerically (no padding strings) to avoid
 * large transient allocations for images/documents.
 */

const IMAGE_TOKENS = 300;

interface Acc {
  chars: number;
  extra: number;
}

function addContent(content: unknown, acc: Acc): void {
  if (typeof content === "string") {
    acc.chars += content.length;
    return;
  }
  if (Array.isArray(content)) {
    for (const block of content) addBlock(block, acc);
  }
}

function addDocument(block: Dict, acc: Acc): void {
  const source = block?.source;
  if (!source || typeof source !== "object") return;
  if (source.type === "text") {
    acc.chars += String(source.data ?? "").length;
  } else if (source.type === "base64" && typeof source.data === "string") {
    // base64 → bytes is 3/4; tokens ≈ bytes / 4 → 0.1875 per base64 char.
    acc.extra += source.data.length * 0.1875;
  }
}

function addBlock(block: Dict, acc: Acc): void {
  if (!block || typeof block !== "object") return;
  switch (block.type) {
    case "text":
    case "thinking":
      acc.chars += String(block.text ?? block.thinking ?? "").length;
      break;
    case "tool_use":
      acc.chars += JSON.stringify(block.input ?? {}).length;
      break;
    case "tool_result":
      addContent(block.content, acc);
      break;
    case "document":
      addDocument(block, acc);
      break;
    case "image":
      acc.extra += IMAGE_TOKENS;
      break;
    default:
      break;
  }
}

export function estimateTokens(body: Dict): number {
  const acc: Acc = { chars: 0, extra: 0 };

  if (typeof body?.system === "string") acc.chars += body.system.length;
  else if (Array.isArray(body?.system)) {
    for (const block of body.system) addBlock(block, acc);
  }

  for (const message of body?.messages ?? []) {
    if (typeof message?.content === "string") {
      acc.chars += message.content.length;
      continue;
    }
    if (Array.isArray(message?.content)) {
      for (const block of message.content) addBlock(block, acc);
    }
  }

  if (Array.isArray(body?.tools)) acc.chars += JSON.stringify(body.tools).length;

  const overhead = (body?.messages?.length ?? 0) * 4 + 8;
  return Math.max(0, Math.ceil(acc.chars / 4) + Math.ceil(acc.extra) + overhead);
}

export function estimateOutputTokens(text: string): number {
  return Math.max(0, Math.ceil(String(text ?? "").length / 4));
}
