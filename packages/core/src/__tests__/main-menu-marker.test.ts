import { describe, expect, it } from "vitest";
import { step, initialState } from "../conversation/index.js";
import * as M from "../conversation/messages.js";
import {
  initialUnifiedEntryState,
  stepUnifiedEntry,
  type UnifiedEntryState,
} from "../unified-entry.js";
import type { Reply } from "../conversation/state.js";

// The MAIN MENU marker (`Reply.mainMenu`) lets each adapter render the main menu its
// own way WITHOUT changing the machine: Telegram swaps it for the inline keyboard M-1,
// WhatsApp keeps the text reply keyboard. The marker is ADDITIVE — the `buttons` field
// still carries `menuButtons()` so adapters that ignore the marker are unaffected.

/** The last reply of a step result (the menu reply, when a flow returns to idle). */
function lastReply(replies: readonly Reply[]): Reply {
  const r = replies.at(-1);
  if (r === undefined) throw new Error("expected at least one reply");
  return r;
}

describe("main menu marker (mainMenuReply)", () => {
  it("/start marks the reply as the main menu and keeps menuButtons() for WhatsApp", () => {
    const res = step(initialState, { kind: "command", command: "/start" });
    const reply = lastReply(res.replies);
    expect(reply.mainMenu).toBe(true);
    // Additive: the text reply keyboard is preserved so WhatsApp renders it unchanged.
    expect(reply.buttons).toEqual(M.menuButtons());
    expect(reply.text).toBe(M.WELCOME);
  });

  it("/cancelar returns to the main menu with the marker", () => {
    const res = step(initialState, { kind: "command", command: "/cancelar" });
    const reply = lastReply(res.replies);
    expect(reply.mainMenu).toBe(true);
    expect(reply.buttons).toEqual(M.menuButtons());
  });

  it("a flow that ends at the menu (search without results) marks its menu reply", () => {
    // Drive the guided search to the point where the backend returns no matches.
    const searching = { flow: "search", step: "searching", draft: { nombre: "Nadie" } } as const;
    const res = step(searching, {
      kind: "effect_result",
      result: { type: "search_persons", results: [] },
    });
    const reply = lastReply(res.replies);
    expect(reply.mainMenu).toBe(true);
    expect(reply.buttons).toEqual(M.menuButtons());
  });

  it("browse zones end marks the menu reply", () => {
    const loading = { flow: "browse_zones", step: "loading" } as const;
    const res = step(loading, {
      kind: "effect_result",
      result: { type: "list_zones", zones: [] },
    });
    const reply = lastReply(res.replies);
    expect(reply.mainMenu).toBe(true);
  });

  it("a mid-flow prompt is NOT marked as the main menu", () => {
    // Starting the register flow asks for the name: that is a flow step, not the menu.
    const res = step(initialState, { kind: "command", command: "/registrar" });
    expect(res.replies.every((r) => r.mainMenu !== true)).toBe(true);
  });

  it("unified entry — returning to the menu after cancel marks the menu reply", () => {
    const noMatch: UnifiedEntryState = {
      ...initialUnifiedEntryState("person"),
      step: "no_match",
    };
    const res = stepUnifiedEntry(noMatch, { kind: "text", text: "no" });
    const reply = lastReply(res.replies);
    expect(reply.mainMenu).toBe(true);
    expect(reply.buttons).toEqual(M.menuButtons());
  });
});
