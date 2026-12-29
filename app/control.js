// Who controls a Space: the person or an agent, never both. Every change of control
// goes through here, whichever button, prompt or agent asks for it. The words are in GLOSSARY.md.
//
// Only this module writes these fields of a Space (state.js sets them on a new one):
//   ownership      "agent" | "user": whose Space it is now
//   control        "agent" | "user": who drives it now
//   controlReason  why the person has it: "manual_takeover", or the permission that is asked
//   handedOff      the agent gave control away itself, for a step only the person can do
//   borrowed       the person's own Space, which they let an agent use for now
//   returned       handed back, and the agent has not acted since
import { EgoError } from "./state.js";

const IN_CONTROL = "EGO_TASK_SPACE_USER_IN_CONTROL";
const NOT_YOURS = "EGO_TASK_SPACE_UNAVAILABLE";
export const PERSON_HAS_CONTROL = "The person has control of this Space. Wait until they press Hand back; nothing else returns control.";

export class SpaceControl {
  // changed(space): control moved, so redraw, save and tell the agents' connections.
  // promptOpen(space): a permission prompt of this Space waits for an answer.
  constructor({ changed = () => {}, promptOpen = () => false, claimTimeout = 120000 } = {}) {
    Object.assign(this, { changed, promptOpen, claimTimeout });
    this.claims = new Map(); // space.id -> {id, space, who, answer(allowed)}, waiting for the person
    this.asked = 0; // each question has its own id, so a late click never answers the next one
  }

  // ---- what an agent may do ----
  mayAct(space) {
    return space.ownership === "agent" && space.control === "agent";
  }

  // An agent sees nothing while the person works. A permission prompt only makes it wait.
  maySee(space) {
    return space.ownership === "agent" && (space.control === "agent" || space.controlReason !== "manual_takeover");
  }

  // `acts`: false when the agent only asks whether it has control.
  require(space, acts = true) {
    if (space.ownership !== "agent") throw new EgoError(`Task space ${space.id} is not claimed by the agent`, NOT_YOURS);
    if (space.control !== "agent") throw new EgoError(space.controlReason || "manual_takeover", IN_CONTROL);
    if (acts) space.returned = false;
  }

  // ---- the person ----
  takeOver(space) {
    if (space.ownership !== "agent") return;
    if (space.borrowed) return this.#toPerson(space); // their own Space: they get it back for good
    this.#set(space, { control: "user", controlReason: "manual_takeover", handedOff: false });
  }

  // Returns whether the agent has control now.
  handBack(space) {
    if (space.ownership !== "agent" || this.promptOpen(space)) return false;
    if (space.control !== "agent") this.#set(space, { control: "agent", controlReason: null, handedOff: false, returned: true });
    return true;
  }

  // ---- permission prompts: they pause an agent that is at work ----
  pause(space, permission) {
    if (this.mayAct(space)) this.#set(space, { control: "user", controlReason: permission });
  }

  // `answered` was settled; `next` still waits. A Take over in the meantime stays as it is.
  promptsAnswered(space, answered, next) {
    if (space.ownership !== "agent" || space.control === "agent" || !answered.includes(space.controlReason)) return;
    this.#set(space, next ? { controlReason: next } : { control: "agent", controlReason: null });
  }

  // ---- the agent ----
  handOff(space) {
    if (space.ownership === "agent" && space.controlReason === "manual_takeover") return; // the person has it already
    this.require(space);
    this.#set(space, { control: "user", controlReason: "manual_takeover", handedOff: true });
  }

  finish(space) {
    this.require(space);
    this.#toPerson(space);
  }

  // Before an agent closes a Space. False: it is the person's, so only the agent's own tabs go.
  mayClose(space) {
    this.require(space);
    return !space.borrowed;
  }

  // An agent asks to use one of the person's Spaces. Resolves once they allow it, else rejects.
  claim(space, who, signal) {
    if (space.ownership === "agent") {
      this.require(space);
      return Promise.resolve();
    }
    if (this.claims.has(space.id)) return Promise.reject(new EgoError("Another agent already asked for this Space. Wait for the person's answer.", NOT_YOURS));
    return new Promise((resolve, reject) => {
      const answer = (allowed, why = "The person did not allow it. Do not ask again unless they tell you to.") => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", gone);
        this.claims.delete(space.id);
        if (allowed) {
          this.#set(space, { ownership: "agent", control: "agent", controlReason: null, borrowed: true });
          resolve();
        } else {
          this.changed(space);
          reject(new EgoError(why, NOT_YOURS));
        }
      };
      const gone = () => answer(false, "The agent stopped waiting.");
      const timer = setTimeout(() => answer(false, "The person did not answer, so the Space stays theirs. Ask them in your reply."), this.claimTimeout);
      signal?.addEventListener("abort", gone);
      this.claims.set(space.id, { id: ++this.asked, space, who, answer });
      this.changed(space);
    });
  }

  answerClaim(id, allowed) {
    [...this.claims.values()].find((c) => c.id === id)?.answer(Boolean(allowed));
  }

  // The Space is closing.
  forget(space) {
    this.claims.get(space.id)?.answer(false, "The person closed this Space.");
  }

  #toPerson(space) {
    this.#set(space, { ownership: "user", control: "user", controlReason: null, handedOff: false, borrowed: false, returned: false });
  }

  #set(space, fields) {
    Object.assign(space, fields);
    this.changed(space);
  }
}
