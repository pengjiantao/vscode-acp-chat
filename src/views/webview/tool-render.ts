import { hasAnsiCodes, ansiToHtml } from "./ansi-render";
import { escapeHtml } from "./html-utils";
import { renderDiff } from "./widget/diff-render";
import type { ToolKind, ToolCallSummary } from "./types";

export interface ToolRenderer {
  renderSummary(info: ToolCallSummary): string;
  renderDetails(info: ToolCallSummary): string;
}

const TOOL_KIND_ICONS: Record<ToolKind, string> = {
  read: "codicon codicon-file-text",
  edit: "codicon codicon-edit",
  write: "codicon codicon-edit",
  delete: "codicon codicon-trash",
  move: "codicon codicon-references",
  search: "codicon codicon-search",
  execute: "codicon codicon-terminal",
  think: "codicon codicon-lightbulb",
  fetch: "codicon codicon-globe",
  switch_mode: "codicon codicon-sync",
  other: "codicon codicon-tools",
};

export function getToolKindIcon(kind?: string): string {
  if (!kind) return "";
  const lower = kind.toLowerCase();

  if (lower in TOOL_KIND_ICONS) {
    return TOOL_KIND_ICONS[lower as ToolKind];
  }

  // Handle technical names by prefix/substring
  if (lower.startsWith("read")) return TOOL_KIND_ICONS.read;
  if (lower.startsWith("write")) return TOOL_KIND_ICONS.write;
  if (
    lower.startsWith("edit") ||
    lower.startsWith("patch") ||
    lower.includes("replace")
  )
    return TOOL_KIND_ICONS.edit;
  if (lower.startsWith("search") || lower.startsWith("grep"))
    return TOOL_KIND_ICONS.search;
  if (
    lower.startsWith("execute") ||
    lower.startsWith("run") ||
    lower === "bash" ||
    lower === "sh"
  )
    return TOOL_KIND_ICONS.execute;
  if (lower.startsWith("delete") || lower.startsWith("remove"))
    return TOOL_KIND_ICONS.delete;
  if (lower.startsWith("move") || lower.startsWith("rename"))
    return TOOL_KIND_ICONS.move;

  return TOOL_KIND_ICONS.other;
}

// 通用信息提取助手
function getIdentifier(info: ToolCallSummary): string {
  const { locations, rawInput, title, kind } = info;

  // 对于 execute 类型工具，优先使用 intent (description)
  const lower = (kind || "").toLowerCase();
  if (
    lower.startsWith("execute") ||
    lower.startsWith("run") ||
    lower === "bash" ||
    lower === "sh"
  ) {
    if (
      rawInput &&
      typeof rawInput.description === "string" &&
      rawInput.description &&
      !isTechnicalName(rawInput.description)
    ) {
      return rawInput.description;
    }
  }

  // 1. 优先从 locations 提取 (后端通常在处理完成后填充)
  if (locations && locations.length > 0) return locations[0].path;

  // 2. 核心：检查是否有人性化的 title。
  // 如果 title 本身已经是一段描述性的文字（含空格且不是技术 ID），直接使用它。
  if (title && !isTechnicalName(title)) return title;

  // 3. 次优：从 rawInput 提取参数 (路径、文件、命令等)
  // 如果工具名是技术性的（如 read_file），提取具体的参数比显示技术名更有用。
  if (rawInput) {
    const p =
      rawInput.path ||
      rawInput.file ||
      rawInput.filePath ||
      rawInput.file_path ||
      rawInput.uri ||
      rawInput.filename ||
      rawInput.filepath ||
      rawInput.file_name ||
      rawInput.target ||
      rawInput.target_file ||
      rawInput.destination ||
      rawInput.destination_path ||
      rawInput.source ||
      rawInput.source_path;
    if (typeof p === "string" && p.length > 0 && p !== "true" && p !== "false")
      return p;

    const q =
      rawInput.pattern ||
      rawInput.query ||
      rawInput.search ||
      rawInput.keyword ||
      rawInput.regex ||
      rawInput.text;
    if (typeof q === "string" && q.length > 0) return q;

    const cmd = rawInput.command || rawInput.cmd || rawInput.script;
    if (typeof cmd === "string" && cmd.length > 0) return cmd;

    // 检查描述字段
    if (
      typeof rawInput.description === "string" &&
      rawInput.description &&
      !isTechnicalName(rawInput.description)
    )
      return rawInput.description;
  }

  // 4. 兜底：尝试从 rawInput 寻找任何其他的实质性字符串字段
  if (rawInput) {
    for (const [key, value] of Object.entries(rawInput)) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        !["tool", "kind", "id", "call_id", "description"].includes(
          key.toLowerCase()
        )
      ) {
        return value;
      }
    }
  }

  return title || "Tool";
}

function isTechnicalName(name: string): boolean {
  if (!name) return true;
  const lower = name.toLowerCase();
  const genericTitles = [
    "bash",
    "sh",
    "shell",
    "execute_command",
    "run_command",
    "read_file",
    "read_text_file",
    "readfile",
    "readtextfile",
    "write_file",
    "write_text_file",
    "writefile",
    "writetextfile",
    "write_to_file",
    "replace_file_content",
    "patch_file",
    "create_file",
    "view_file",
    "ls",
    "list_dir",
    "list_directory",
    "grep",
    "grep_search",
    "tool",
    "read",
    "write",
    "search",
    "execute",
    "run",
    "move",
    "delete",
    "remove",
    "edit",
    "think",
    "fetch",
    "curl",
    "wget",
    "http",
    "read file",
    "write file",
    "edit file",
    "delete file",
    "run command",
    "run shell command",
    "execute command",
    "search files",
    "list files",
    "list directory",
  ];

  return (
    genericTitles.includes(lower) ||
    // 如果没有空格且包含 _ 或 -，或者全是小写字母且较短，通常是技术性的工具名
    (!name.includes(" ") && (name.includes("_") || name.includes("-"))) ||
    // 全小写字母无空格且较短
    (name.length < 20 && /^[a-z]+$/.test(lower)) ||
    // 类似于 "Read XXX" 的简短动作描述 (只有两个词，第一个词是 generic)
    (name.split(" ").length <= 2 &&
      genericTitles.some((gt) => lower.startsWith(gt + " ")))
  );
}

function normalizeKindLabel(kind: string | undefined): string {
  if (!kind) return "Tool";
  const lower = kind.toLowerCase();

  if (lower.startsWith("read")) return "Read";
  if (lower.startsWith("write")) return "Write";
  if (
    lower.startsWith("edit") ||
    lower.startsWith("patch") ||
    lower.includes("replace")
  )
    return "Edit";
  if (lower.startsWith("search") || lower.startsWith("grep")) return "Search";
  if (
    lower.startsWith("execute") ||
    lower.startsWith("run") ||
    lower === "bash" ||
    lower === "sh"
  )
    return "Run";
  if (lower.startsWith("delete") || lower.startsWith("remove")) return "Delete";
  if (lower.startsWith("move") || lower.startsWith("rename")) return "Move";

  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

function renderExecuteDetails(info: ToolCallSummary): string {
  const { rawInput, rawOutput, terminalOutput } = info;
  let html = "";

  const command =
    rawInput?.command || rawInput?.cmd || rawInput?.script || rawInput?.pattern;

  const otherInputEntries = rawInput
    ? Object.entries(rawInput).filter(([k]) => {
        const skipCmdKeys = ["command", "cmd", "script", "pattern"];
        if (skipCmdKeys.includes(k)) return false;
        return rawInput[k] !== undefined;
      })
    : [];

  let outputText = "";
  let isTerminal = false;

  if (terminalOutput) {
    outputText = terminalOutput;
    isTerminal = hasAnsiCodes(outputText);
  } else {
    outputText = extractRawOutputText(rawOutput);
  }

  const hasInput = command || otherInputEntries.length > 0;
  const hasOutput = outputText.length > 0;

  if (!hasInput && !hasOutput) return "";

  html += '<div class="io-block">';

  if (hasInput) {
    html += '<div class="io-block-input">';
    html += '<div class="code-block-wrapper"><pre class="detail-input">';
    if (command) {
      const fullCmd = escapeHtml(formatValueForDisplay(command));
      const truncated =
        fullCmd.length > 120 ? fullCmd.slice(0, 117) + "..." : fullCmd;
      html += `<div class="io-cmd-line" acp-title="${fullCmd}"><strong>$ ${truncated}</strong></div>`;
    }
    for (const [key, value] of otherInputEntries) {
      const displayValue = formatValueForDisplay(value);
      html += `<div><span class="param-key">${key}:</span> ${escapeHtml(displayValue)}</div>`;
    }
    html +=
      '</pre><button class="code-copy-btn" acp-title="Copy input"><span class="codicon codicon-copy"></span></button></div></div>';
  }

  if (hasOutput) {
    const outputHtml = isTerminal
      ? ansiToHtml(outputText)
      : escapeHtml(outputText);
    const terminalClass = isTerminal ? " terminal" : "";
    html += `<div class="io-block-output"><div class="code-block-wrapper"><pre class="tool-output${terminalClass}">${outputHtml}</pre><button class="code-copy-btn" acp-title="Copy output"><span class="codicon codicon-copy"></span></button></div></div>`;
  }

  html += "</div>";
  return html;
}

const BaseRenderer: ToolRenderer = {
  renderSummary(info: ToolCallSummary): string {
    const { kind, duration } = info;
    const iconClass = getToolKindIcon(kind);
    const icon = iconClass ? `<span class="${iconClass}"></span>` : "";
    const durationStr = duration ? ` | ${formatDuration(duration)}` : "";
    const identifier = getIdentifier(info);

    let kindLabel = normalizeKindLabel(kind);
    // Suppress the generic "Other:" prefix since it carries no useful meaning to the user.
    const hideKindLabel = kindLabel === "Other";

    return `
      ${icon ? `<span class="tool-kind-icon">${icon}</span> ` : ""}
      <span class="tool-name">${hideKindLabel ? "" : `<strong>${kindLabel}:</strong> `}${escapeHtml(identifier)}${durationStr}</span>
    `;
  },

  renderDetails(info: ToolCallSummary): string {
    const { rawInput, rawOutput, content, terminalOutput } = info;
    let html = '<div class="tool-details-panel">';

    // Input Parameters
    if (rawInput) {
      const skipInputKeys = [
        "description",
        "content",
        "text",
        "newContent",
        "newText",
        "new_string",
        "old_string",
        "replacement",
        "path",
        "file",
        "filePath",
        "file_path",
        "filename",
        "uri",
      ];

      const hasDiff = content?.some((c) => c.type === "diff");

      const hasMeaningfulInput = Object.keys(rawInput).some((k) => {
        if (k === "description") return false;
        if (hasDiff && skipInputKeys.includes(k)) return false;
        return rawInput[k] !== undefined;
      });

      if (hasMeaningfulInput) {
        html +=
          '<div class="detail-section"><span class="detail-label">Input:</span>';
        html += '<div class="code-block-wrapper"><pre class="detail-input">';
        for (const [key, value] of Object.entries(rawInput)) {
          if (key === "description") continue;
          if (hasDiff && skipInputKeys.includes(key)) continue;

          if (value !== undefined) {
            const displayValue = formatValueForDisplay(value);
            if (key === "command" || key === "pattern") {
              html += `<div><strong>$ ${escapeHtml(displayValue)}</strong></div>`;
            } else {
              html += `<div><span class="param-key">${key}:</span> ${escapeHtml(displayValue)}</div>`;
            }
          }
        }
        html +=
          '</pre><button class="code-copy-btn" acp-title="Copy input"><span class="codicon codicon-copy"></span></button></div></div>';
      }
    }

    // Output / Content
    let hasOutput = false;
    if (content && content.length > 0) {
      for (const item of content) {
        if (item.type === "content" && item.content?.text) {
          html += `<div class="detail-section"><span class="detail-label">Output:</span>`;
          html += `<div class="code-block-wrapper"><pre class="tool-output">${escapeHtml(item.content.text)}</pre><button class="code-copy-btn" acp-title="Copy output"><span class="codicon codicon-copy"></span></button></div></div>`;
          hasOutput = true;
        } else if (item.type === "terminal") {
          const output = terminalOutput || "";
          const hasAnsi = hasAnsiCodes(output);
          const outputHtml = hasAnsi ? ansiToHtml(output) : escapeHtml(output);
          const terminalClass = hasAnsi ? " terminal" : "";
          html += `<div class="detail-section"><span class="detail-label">Terminal:</span>`;
          html += `<div class="code-block-wrapper"><pre class="tool-output${terminalClass}">${outputHtml}</pre><button class="code-copy-btn" acp-title="Copy terminal output"><span class="codicon codicon-copy"></span></button></div></div>`;
          hasOutput = true;
        } else if (item.type === "diff") {
          html += renderDiff(item.path, item.oldText, item.newText);
          hasOutput = true;
        }
      }
    }

    if (!hasOutput) {
      const output = terminalOutput || extractRawOutputText(rawOutput);

      if (output) {
        const hasAnsi = hasAnsiCodes(output);
        const outputHtml = hasAnsi ? ansiToHtml(output) : escapeHtml(output);
        const terminalClass = hasAnsi ? " terminal" : "";
        html += `<div class="detail-section"><span class="detail-label">Output:</span>`;
        html += `<div class="code-block-wrapper"><pre class="tool-output${terminalClass}">${outputHtml}</pre><button class="code-copy-btn" acp-title="Copy output"><span class="codicon codicon-copy"></span></button></div></div>`;
      }
    }

    html += "</div>";
    return html;
  },
};

// 专用渲染器映射
function renderFileEditDetails(info: ToolCallSummary): string {
  const diffItem = info.content?.find((c) => c.type === "diff");
  if (diffItem) {
    return renderDiff(diffItem.path, diffItem.oldText, diffItem.newText);
  }
  let html = '<div class="tool-details-panel">';
  let hasOutput = false;
  if (info.content) {
    for (const item of info.content) {
      if (item.type === "content" && item.content?.text) {
        html += `<div class="code-block-wrapper"><pre class="tool-output">${escapeHtml(item.content.text)}</pre></div>`;
        hasOutput = true;
      }
    }
  }
  if (!hasOutput) {
    const output = info.terminalOutput || extractRawOutputText(info.rawOutput);
    if (output) {
      const hasAnsi = hasAnsiCodes(output);
      const outputHtml = hasAnsi ? ansiToHtml(output) : escapeHtml(output);
      const terminalClass = hasAnsi ? " terminal" : "";
      html += `<div class="code-block-wrapper"><pre class="tool-output${terminalClass}">${outputHtml}</pre></div>`;
    }
  }
  html += "</div>";
  return html;
}

const Renderers: Partial<Record<ToolKind, ToolRenderer>> = {
  edit: {
    ...BaseRenderer,
    renderDetails: renderFileEditDetails,
  },
  write: {
    ...BaseRenderer,
    renderDetails: renderFileEditDetails,
  },
  execute: {
    ...BaseRenderer,
    renderDetails: renderExecuteDetails,
  },
  read: {
    ...BaseRenderer,
    renderSummary(info) {
      const path = getIdentifier(info);
      const limit = info.rawInput?.limit;
      const offset = info.rawInput?.offset;
      let suffix = "";
      if (typeof limit === "number" && limit > 0) {
        const startLine = typeof offset === "number" ? offset + 1 : 1;
        const endLine = startLine + limit - 1;
        suffix = ` (lines ${startLine}-${endLine})`;
      }
      const durationStr = info.duration
        ? ` | ${formatDuration(info.duration)}`
        : "";
      return `
        <span class="tool-kind-icon"><span class="codicon codicon-file-text"></span></span>
        <span class="tool-name"><strong>Read:</strong> ${escapeHtml(path)}${suffix}${durationStr}</span>
      `;
    },
  },
  search: {
    ...BaseRenderer,
    renderSummary(info) {
      const query = getIdentifier(info);
      const durationStr = info.duration
        ? ` | ${formatDuration(info.duration)}`
        : "";
      return `
        <span class="tool-kind-icon"><span class="codicon codicon-search"></span></span>
        <span class="tool-name"><strong>Search:</strong> "${escapeHtml(query)}"${durationStr}</span>
      `;
    },
  },
};

export function renderToolSummary(info: ToolCallSummary): string {
  const renderer = Renderers[info.kind as ToolKind] || BaseRenderer;
  return renderer.renderSummary(info);
}

export function renderToolDetails(info: ToolCallSummary): string {
  const renderer = Renderers[info.kind as ToolKind] || BaseRenderer;
  return renderer.renderDetails(info);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}m`;
}

function formatValueForDisplay(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function extractRawOutputText(rawOutput: unknown): string {
  if (rawOutput === undefined || rawOutput === null) {
    return "";
  }
  if (typeof rawOutput === "string") {
    return rawOutput;
  }
  if (typeof rawOutput === "object") {
    const record = rawOutput as Record<string, unknown>;
    if (typeof record.formatted_output === "string") {
      return record.formatted_output;
    }
    if (typeof record.text === "string") {
      return record.text;
    }
    if (typeof record.output === "string") {
      return record.output;
    }
  }
  return formatValueForDisplay(rawOutput);
}
