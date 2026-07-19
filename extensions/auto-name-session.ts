/**
 * Auto-name session on quit.
 *
 * Use /bye to exit. If the session has no name, asks the LLM to summarize
 * the conversation into a short name (project · branch · ≤8-word intent),
 * then shows Confirm/Skip. Either way, shuts down after.
 *
 * Does NOT bind Ctrl+D (conflicts with pi internals). Use /quit.
 */

import { complete } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { basename } from "node:path";

function getGitInfo(cwd: string): { project: string; branch: string } {
  let project = basename(cwd);
  let branch = "";
  try {
    const root = execSync("git rev-parse --show-toplevel", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim();
    if (root) project = basename(root);
  } catch { /* not a git repo */ }
  try {
    branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim();
  } catch { /* ignore */ }
  return { project, branch };
}

function getConversationText(ctx: ExtensionCommandContext): string {
  const lines: string[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message") continue;
    const msg = entry.message;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text =
      typeof msg.content === "string"
        ? msg.content
        : (msg.content as Array<{ type: string; text?: string }>)
          .filter((c) => c.type === "text" && c.text)
          .map((c) => c.text!)
          .join(" ");
    if (text.trim()) lines.push(`${msg.role === "user" ? "User" : "Assistant"}: ${text.trim()}`);
  }
  return lines.join("\n\n");
}

async function buildProposedName(ctx: ExtensionCommandContext): Promise<string | null> {
  const conversationText = getConversationText(ctx);
  if (!conversationText.trim()) return null;

  const { project, branch } = getGitInfo(ctx.cwd);
  const prefix = [project, branch].filter(Boolean).join(" · ");

  const model = ctx.model;
  if (!model) return null;

  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok || !auth.apiKey) return null;

  const response = await complete(
    model,
    {
      messages: [
        {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: [
                "Summarize what the user worked on in 8 words or fewer, written as a first-person label (e.g. 'fix auth bug', 'add dark mode', not 'user wants to fix auth bug').",
                "Output ONLY the label, no punctuation at the end, no quotes.",
                "",
                "<conversation>",
                conversationText.slice(0, 4000),
                "</conversation>",
              ].join("\n"),
            },
          ],
          timestamp: Date.now(),
        },
      ],
    },
    { apiKey: auth.apiKey, headers: auth.headers, env: auth.env },
  );

  const summary = response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text.trim())
    .join(" ")
    .trim();

  if (!summary) return null;
  return prefix ? `${prefix} · ${summary}` : summary;
}

async function maybeNameAndQuit(ctx: ExtensionCommandContext, pi: ExtensionAPI) {
  if (!pi.getSessionName() && ctx.hasUI) {
    ctx.ui.notify("Generating session name…", "info");
    let proposed: string | null = null;
    try {
      proposed = await buildProposedName(ctx);
    } catch { /* LLM failed — skip */ }

    if (proposed) {
      const choice = await ctx.ui.select(
        `Name this session? → ${proposed}`,
        ["Confirm", "Skip"],
      );
      if (choice === "Confirm") {
        pi.setSessionName(proposed);
      }
    }
  }

  ctx.shutdown();
}

export default function(pi: ExtensionAPI) {
  pi.registerCommand("bye", {
    description: "Exit pi, prompts to name session if unnamed",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      await maybeNameAndQuit(ctx, pi);
    },
  });
}
