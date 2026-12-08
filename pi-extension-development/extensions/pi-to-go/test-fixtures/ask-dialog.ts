/**
 * pi-to-go e2e fixture (pi-to-go.md §11, known limit 3): open a real
 * `ctx.ui.select` dialog on a trigger a driver can fire from RPC.
 *
 * The driver fires `pi.registerCommand` by sending a `prompt` RPC line whose text
 * starts with the command name: pi executes extension commands immediately, even
 * while a run streams, and no model round trip is involved. The handler then
 * awaits `ctx.ui.select`, which in RPC mode emits an `extension_ui_request` and
 * blocks until the driver answers with the matching `extension_ui_response`.
 * pi's ui_prompt wrapper fires `ui_prompt_start` on the way in and
 * `ui_prompt_end` on the way out, so the bridge reports `blocked` true and then
 * cleared — the §11 `blocked` assertion with the same wrapper the real
 * permission system uses (§16 item 2).
 *
 * Nothing else: no event handlers, no state, no socket. The bridge is loaded
 * separately by the driver; this file only produces the dialog.
 */

import type { ExtensionAPI, ExtensionContext } from "../pi.ts";

/** Command name the driver fires as `/pi-to-go-ask`. */
export const ASK_COMMAND = "pi-to-go-ask";

/** Options of the dialog when the driver supplies none. */
export const DEFAULT_OPTIONS = ["yes", "no"];

/** The answer the fixture reports at the desk. */
export const ANSWER_PREFIX = "pi-to-go fixture answer: ";

/** Comma-separated options from the command args, the defaults when absent. */
function optionsFrom(args: string): string[] {
  const trimmed = args.trim();
  if (trimmed === "") return [...DEFAULT_OPTIONS];
  return trimmed.split(",").map((option) => option.trim());
}

export default function askDialog(pi: ExtensionAPI): void {
  pi.registerCommand(ASK_COMMAND, {
    description: "Open a ctx.ui.select dialog so the bridge reports blocked",
    handler: async (args: string, ctx: ExtensionContext): Promise<void> => {
      // Blocks here: the dialog is open until the RPC host answers it.
      const answer = await ctx.ui.select("pi-to-go e2e fixture", optionsFrom(args));
      ctx.ui.notify(`${ANSWER_PREFIX}${answer ?? "cancelled"}`, "info");
    },
  });
}
