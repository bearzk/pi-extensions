/**
 * MCP Debug Panel — live trace viewer for tool calls
 *
 * Shortcuts (work from editor, no command needed):
 *   ctrl+shift+e  — expand/collapse latest visible call
 *   ctrl+shift+f  — open filter prompt (type tool name substring, e.g. "jira")
 *
 * Commands:
 *   /mcp-debug          — toggle panel on/off
 *   /mcp-debug N        — expand/collapse call #N
 *   /mcp-debug clear    — clear call history
 *   /mcp-debug filter   — toggle built-in tools filter
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

// ── Types ─────────────────────────────────────────────────────────────────────

interface CallRecord {
  id: string;
  seq: number;
  toolName: string;
  args: unknown;
  result?: unknown;
  isError: boolean;
  startedAt: number;
  durationMs?: number;
  status: "running" | "done" | "error";
  depth: number;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function extractResult(
  content: Array<{ type: string; text?: string }> | undefined,
): unknown {
  const first = content?.[0];
  if (first?.type === "text" && first.text != null) {
    try { return JSON.parse(first.text); } catch { return first.text; }
  }
  return content;
}

function safeJsonSnippet(value: unknown, maxLen: number): string {
  try {
    const s = JSON.stringify(value);
    return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + "\u2026";
  } catch {
    return String(value).slice(0, maxLen);
  }
}

function jsonLines(value: unknown, maxWidth: number): string[] {
  try {
    const pretty = JSON.stringify(value, null, 2);
    const all = pretty.split("\n");
    const cap = 40;
    const out = all.slice(0, cap).map((l) =>
      l.length > maxWidth ? l.slice(0, maxWidth - 1) + "\u2026" : l,
    );
    if (all.length > cap) out.push(`\u2026 ${all.length - cap} more lines`);
    return out;
  } catch {
    return [String(value)];
  }
}

const BUILT_INS = new Set([
  "bash", "read", "write", "edit", "codemode", "subagent", "bg_wait",
  "intercom", "lsp_diagnostics", "lsp_hover", "lsp_definition",
  "lsp_references", "lsp_symbols", "mem_search", "palace_experience",
  "palace_recall", "palace_reflect", "contact_supervisor", "subagent_supervisor",
]);

// ── Extension ─────────────────────────────────────────────────────────────────

export default function mcpDebugExtension(pi: ExtensionAPI) {
  let enabled = false;
  let mcpOnly = false;
  let filterKeyword = "";  // substring match on tool name

  let calls: CallRecord[] = [];
  let seq = 0;
  const callMap = new Map<string, CallRecord>();
  const expandedSeqs = new Set<number>();

  // Set by widget factory when TUI first renders it; cleared on dispose.
  let _widgetTui: { requestRender(): void } | undefined;
  let _widgetComp: { invalidate(): void } | undefined;

  function invalidateAndRender() {
    _widgetComp?.invalidate();
    _widgetTui?.requestRender();
  }

  function filteredCalls(): CallRecord[] {
    if (!filterKeyword) return calls;
    return calls.filter((c) => {
      if (c.toolName.toLowerCase().includes(filterKeyword)) return true;
      try { if (JSON.stringify(c.args).toLowerCase().includes(filterKeyword)) return true; } catch {}
      try { if (JSON.stringify(c.result).toLowerCase().includes(filterKeyword)) return true; } catch {}
      return false;
    });
  }

  // ── Widget factory ────────────────────────────────────────────────────────

  function buildWidgetFactory() {
    return (tui: any, _theme: any) => {
      _widgetTui = tui;

      const A   = "\x1b[38;5;141m"; // accent purple
      const DIM = "\x1b[2m";
      const B   = "\x1b[1m";
      const R   = "\x1b[0m";
      const GRN = "\x1b[32m";
      const RED = "\x1b[31m";
      const YLW = "\x1b[33m";
      const BLU = "\x1b[34m";
      const BGX = "\x1b[48;5;235m";

      let cachedLines: string[] | undefined;
      let cachedWidth: number | undefined;

      const comp = {
        invalidate() {
          cachedLines = undefined;
          cachedWidth = undefined;
        },
        render(width: number): string[] {
          if (cachedLines && cachedWidth === width) return cachedLines;
          cachedWidth = width;
          const lines: string[] = [];
          const visible = filteredCalls();
          const okCount = calls.filter((c) => c.status === "done" && !c.isError).length;

          // ── header
          const filterBadge = filterKeyword ? `  ${YLW}/${filterKeyword}/${R}` : "";
          lines.push(truncateToWidth(
            `${A}${B}\u25c6 MCP Debug${R}  ${DIM}${mcpOnly ? "mcp only" : "all tools"}${R}${filterBadge}`,
            width,
          ));

          if (visible.length === 0) {
            lines.push(truncateToWidth(
              calls.length === 0
                ? `${DIM}  waiting for tool calls\u2026${R}`
                : `${DIM}  no calls match '${filterKeyword}' \u2014 ${R}${DIM}^\u21e7/ to change${R}`,
              width,
            ));
          } else {
            const countStr = filterKeyword
              ? `${visible.length}/${calls.length}`
              : `${calls.length}`;
            lines.push(truncateToWidth(
              `${DIM}${countStr} call${visible.length === 1 ? "" : "s"} \u00b7 ${R}${GRN}${okCount} ok${R}  ${DIM}^\u21e7E expand \u00b7 ^\u21e7X clear \u00b7 ^\u21e7/ filter${R}`,
              width,
            ));
          }
          lines.push(truncateToWidth(`${DIM}${"\u2500".repeat(width)}${R}`, width));

          // ── rows
          for (const call of visible) {
            const isExpanded = expandedSeqs.has(call.seq);
            const icon    = call.status === "running" ? `${YLW}~${R}`
              : call.isError ? `${RED}\u2717${R}` : `${GRN}\u2713${R}`;
            const bracket = isExpanded ? `${BLU}[\u25bc]${R}` : `${DIM}[ ]${R}`;
            const seqStr  = `${DIM}${String(call.seq).padStart(2, " ")}.${R}`;
            const dur     = call.durationMs != null
              ? `${DIM} \u00b7 ${call.durationMs}ms${R}`
              : call.status === "running" ? `${YLW} \u00b7 \u2026${R}` : "";
            const nest    = call.depth > 0
              ? `${DIM}${"|  ".repeat(call.depth - 1)}\u2514\u2500 ${R}` : "";

            lines.push(truncateToWidth(
              `${bracket} ${seqStr} ${icon} ${nest}${A}${call.toolName}${R} ${DIM}${safeJsonSnippet(call.args, 35)}${R}${dur}`,
              width,
            ));

            if (isExpanded && call.status !== "running") {
              lines.push(truncateToWidth(`${BGX}  ${B}args${R}`, width));
              for (const l of jsonLines(call.args, width - 4))
                lines.push(truncateToWidth(`${BGX}    ${DIM}${l}${R}`, width));
              lines.push(truncateToWidth(`${BGX}  ${B}result${R}`, width));
              for (const l of jsonLines(call.result, width - 4))
                lines.push(truncateToWidth(`${BGX}    ${DIM}${l}${R}`, width));
              lines.push("");
            }
          }

          cachedLines = lines;
          return lines;
        },
        dispose() {
          _widgetTui = undefined;
          _widgetComp = undefined;
        },
      };

      _widgetComp = comp;
      return comp;
    };
  }

  // ── Event listeners ───────────────────────────────────────────────────────

  pi.on("agent_start", () => {
    if (!enabled) return;
    calls = []; seq = 0; callMap.clear(); expandedSeqs.clear();
    invalidateAndRender();
  });

  pi.on("tool_execution_start", (event: any) => {
    if (!enabled) return;
    if (mcpOnly && BUILT_INS.has(event.toolName)) return;
    seq++;
    const depth = (event.toolCallId.match(/\//g) ?? []).length;
    const record: CallRecord = {
      id: event.toolCallId, seq,
      toolName: event.toolName,
      args: event.args,
      isError: false,
      startedAt: Date.now(),
      status: "running",
      depth,
    };
    calls.push(record);
    callMap.set(event.toolCallId, record);
    invalidateAndRender();
  });

  pi.on("tool_result", (event: any) => {
    const record = callMap.get(event.toolCallId);
    if (!record) return;
    record.isError = event.isError;
    record.result = extractResult(event.content);
  });

  pi.on("tool_execution_end", (event: any) => {
    const record = callMap.get(event.toolCallId);
    if (!record) return;
    record.durationMs = event.durationMs;
    record.isError = event.isError;
    record.status = record.isError ? "error" : "done";
    // nested calls (inside codemode) skip tool_result — pick up result here
    if (record.result === undefined && event.result != null) {
      const raw = event.result as { content?: Array<{ type: string; text?: string }> };
      record.result = extractResult(raw?.content);
    }
    invalidateAndRender();
  });

  // ── Shortcuts ─────────────────────────────────────────────────────────────

  pi.registerShortcut("ctrl+shift+x", {
    description: "MCP debug: clear call history",
    handler: async (_ctx) => {
      if (!enabled) return;
      calls = []; seq = 0; callMap.clear(); expandedSeqs.clear(); filterKeyword = "";
      invalidateAndRender();
    },
  });

  pi.registerShortcut("ctrl+shift+e", {
    description: "MCP debug: expand/collapse latest visible call",
    handler: async (_ctx) => {
      if (!enabled) return;
      const visible = filteredCalls();
      const last = visible[visible.length - 1];
      if (!last) return;
      if (expandedSeqs.has(last.seq)) expandedSeqs.delete(last.seq);
      else expandedSeqs.add(last.seq);
      invalidateAndRender();
    },
  });

  pi.registerShortcut("ctrl+shift+/", {
    description: "MCP debug: filter calls by tool name",
    handler: async (ctx) => {
      if (!enabled) return;
      const current = filterKeyword;
      const input = await ctx.ui.input(
        "Filter MCP debug",
        current ? `current: '${current}' \u2014 clear to show all` : "tool name substring, e.g. jira",
        { value: current },
      );
      if (input === undefined) return; // Esc = cancelled, keep current filter
      filterKeyword = input.trim().toLowerCase();
      expandedSeqs.clear();
      invalidateAndRender();
      ctx.ui.notify(
        filterKeyword ? `MCP debug: showing '${filterKeyword}'` : "MCP debug: filter cleared",
        "info",
      );
    },
  });

  // ── Command ───────────────────────────────────────────────────────────────

  pi.registerCommand("mcp-debug", {
    description: "Toggle MCP debug panel (N | clear | filter)",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("mcp-debug requires TUI mode", "error");
        return;
      }

      const parts = args.trim().toLowerCase().split(/\s+/);
      const cmd = parts[0] ?? "";

      // bare number → expand/collapse that call
      if (/^\d+$/.test(cmd)) {
        if (!enabled) { ctx.ui.notify("MCP debug not active", "warning"); return; }
        const n = parseInt(cmd, 10);
        const rec = calls.find((c) => c.seq === n);
        if (!rec) { ctx.ui.notify(`No call #${n}`, "warning"); return; }
        if (expandedSeqs.has(n)) { expandedSeqs.delete(n); ctx.ui.notify(`#${n} collapsed`, "info"); }
        else { expandedSeqs.add(n); ctx.ui.notify(`#${n} ${rec.toolName} expanded`, "info"); }
        invalidateAndRender();
        return;
      }

      if (cmd === "clear") {
        calls = []; seq = 0; callMap.clear(); expandedSeqs.clear(); filterKeyword = "";
        invalidateAndRender();
        ctx.ui.notify("MCP debug: cleared", "info");
        return;
      }

      if (cmd === "filter") {
        mcpOnly = !mcpOnly;
        ctx.ui.notify(mcpOnly ? "MCP debug: non-built-in only" : "MCP debug: all tools", "info");
        invalidateAndRender();
        return;
      }

      // toggle / on / off
      if (cmd === "on") enabled = true;
      else if (cmd === "off") enabled = false;
      else enabled = !enabled;

      if (enabled) {
        ctx.ui.setWidget("mcp-debug", buildWidgetFactory());
        ctx.ui.setStatus("mcp-debug", "mcp-debug \u25c6");
        ctx.ui.notify("MCP debug on  (ctrl+shift+/ to filter, ctrl+shift+e to expand)", "info");
      } else {
        ctx.ui.setWidget("mcp-debug", undefined);
        ctx.ui.setStatus("mcp-debug", undefined);
        filterKeyword = "";
        ctx.ui.notify("MCP debug off", "info");
      }
    },
  });
}
