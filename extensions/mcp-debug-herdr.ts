/**
 * mcp-debug-herdr — bridge between Pi tool calls and the Herdr tool-calls mod.
 *
 * Writes live tool call data to ~/.config/herdr-app/tool-calls-data.json
 * whenever a tool call starts, results, or ends.
 *
 * The Herdr `tool-calls` mod watches that file and renders it in the sidebar.
 *
 * Data shape:
 *   { [terminalAddress]: { session: string, calls: CallRecord[] } }
 *
 * Only runs when HERDR_ENV=1 (inside a Herdr pane).
 * Clears its own terminal's entry on agent_start (new session).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// ── Types ─────────────────────────────────────────────────────────────────────

interface CallRecord {
  seq: number;
  toolName: string;
  args: unknown;
  result?: unknown;
  isError: boolean;
  isMcp: boolean;
  startedAt: number;
  durationMs?: number;
  status: "running" | "done" | "error";
  depth: number;
}

// ── Config ────────────────────────────────────────────────────────────────────

const BUILT_INS = new Set([
  "bash", "read", "write", "edit", "codemode", "subagent", "bg_wait",
  "intercom", "lsp_diagnostics", "lsp_hover", "lsp_definition",
  "lsp_references", "lsp_symbols", "mem_search", "palace_experience",
  "palace_recall", "palace_reflect", "contact_supervisor", "subagent_supervisor",
]);

const MAX_CALLS = 200; // keep last N per terminal

// ── Helpers ───────────────────────────────────────────────────────────────────

function herdrAppHome(): string {
  return process.env.HERDR_APP_HOME
    ?? join(homedir(), ".config", "herdr-app");
}

function dataFilePath(): string {
  return join(herdrAppHome(), "tool-calls-data.json");
}

function extractResult(
  content: Array<{ type: string; text?: string }> | undefined,
): unknown {
  const first = content?.[0];
  if (first?.type === "text" && first.text != null) {
    try { return JSON.parse(first.text); } catch { return first.text; }
  }
  return content;
}

// ── Extension ─────────────────────────────────────────────────────────────────

export default function mcpDebugHerdrExtension(pi: ExtensionAPI) {
  // Only active inside a Herdr-managed terminal (HC_TERMINAL_ID is set by herdr-core)
  const terminalAddr = process.env.HC_TERMINAL_ID;
  if (!terminalAddr) return;

  let seq = 0;
  const calls: CallRecord[] = [];
  const callMap = new Map<string, CallRecord>();
  let session = "";
  let writeScheduled = false;

  // ── File I/O ──────────────────────────────────────────────────────────────

  // Debounced write: batch rapid updates into one write per tick
  function scheduleWrite() {
    if (writeScheduled) return;
    writeScheduled = true;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    setTimeout(() => {
      writeScheduled = false;
      void writeData();
    });
  }

  async function writeData() {
    const filePath = dataFilePath();
    // Read existing data (other terminals may have their own entries)
    let existing: Record<string, unknown> = {};
    try {
      const raw = await readFile(filePath, "utf8");
      existing = JSON.parse(raw);
    } catch { /* first write or parse error — start fresh */ }

    // Update our terminal's entry
    existing[terminalAddr] = {
      session,
      updatedAt: Date.now(),
      calls: calls.slice(-MAX_CALLS),
    };

    // Prune entries older than 1 hour (stale terminals)
    const cutoff = Date.now() - 3_600_000;
    for (const [addr, entry] of Object.entries(existing)) {
      if (addr !== terminalAddr && typeof entry === "object" && entry !== null) {
        const e = entry as { updatedAt?: number };
        if (e.updatedAt != null && e.updatedAt < cutoff) {
          delete existing[addr];
        }
      }
    }

    try {
      await mkdir(herdrAppHome(), { recursive: true });
      await writeFile(filePath, JSON.stringify(existing), "utf8");
    } catch { /* non-fatal: mod will just show stale data */ }
  }

  // ── Session tracking ──────────────────────────────────────────────────────

  function updateSession(ctx: any) {
    try {
      // Pi exposes the session name via sessionManager
      const name = ctx?.sessionManager?.getSessionName?.();
      if (typeof name === "string" && name) session = name;
    } catch { /* ignore */ }
  }

  // ── Event listeners ───────────────────────────────────────────────────────

  pi.on("agent_start", (_event: any, ctx: any) => {
    calls.length = 0;
    callMap.clear();
    seq = 0;
    updateSession(ctx);
    scheduleWrite();
  });

  pi.on("session_start", (_event: any, ctx: any) => {
    updateSession(ctx);
  });

  pi.on("tool_execution_start", (event: any) => {
    seq++;
    const depth = (event.toolCallId?.match(/\//g) ?? []).length;
    const isMcp = !BUILT_INS.has(event.toolName);
    const record: CallRecord = {
      seq,
      toolName: event.toolName,
      args: event.args,
      isError: false,
      isMcp,
      startedAt: Date.now(),
      status: "running",
      depth,
    };
    calls.push(record);
    callMap.set(event.toolCallId, record);
    scheduleWrite();
  });

  pi.on("tool_result", (event: any) => {
    const record = callMap.get(event.toolCallId);
    if (!record) return;
    record.isError = event.isError;
    record.result = extractResult(event.content);
    // no scheduleWrite here — tool_execution_end follows immediately
  });

  pi.on("tool_execution_end", (event: any) => {
    const record = callMap.get(event.toolCallId);
    if (!record) return;
    record.durationMs = event.durationMs;
    record.isError = event.isError;
    record.status = record.isError ? "error" : "done";
    if (record.result === undefined && event.result != null) {
      const raw = event.result as { content?: Array<{ type: string; text?: string }> };
      record.result = extractResult(raw?.content);
    }
    scheduleWrite();
  });
}
