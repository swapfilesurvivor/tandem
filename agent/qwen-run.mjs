// One Qwen run (tandem-qwen.mjs) in one Agent Space, plus a checked, structured result.
// Used by tandem-sequence.mjs when a sequence's agent is Qwen.
//
// Qwen answers in plain words. A second, small Ollama call turns that answer into the
// result shape a sequence needs ({summary, items, passed}), using Ollama's JSON-schema
// output. A reply that still does not fit is retried once, then the plain answer is kept.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OLLAMA = process.env.OLLAMA_HOST ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, "")}` : "http://127.0.0.1:11434";
export const qwenModel = () => process.env.TANDEM_QWEN_MODEL || "qwen3-vl:8b-instruct";

// Runs tandem-qwen for one task. say(type, text) gets its events. The promise has .stop().
export function runQwen({ task, space, cont, steps = 18, say = () => {} }) {
  const args = [path.join(here, "tandem-qwen.mjs"), "--json", "--no-finish", "--no-plan", "--space", space, "--steps", String(steps), "--model", qwenModel()];
  if (cont) args.push("--continue");
  else args.push("--start", "about:blank");
  args.push(task);
  let proc;
  const done = new Promise((resolve) => {
    proc = spawn(process.execPath, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    let err = "";
    let answer = null;
    let asked = null;
    const notes = [];
    proc.stderr.on("data", (d) => (err += d));
    proc.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "done") answer = ev.text;
        else if (ev.type === "ask") asked = ev.text;
        else {
          if (ev.type === "note") notes.push(ev.text);
          if (ev.type !== "info" || !String(ev.text).startsWith("▶")) say(ev.type, ev.text);
        }
      }
    });
    proc.on("error", (e) => resolve({ ok: false, error: e.message }));
    proc.on("close", () => {
      if (answer != null) resolve({ ok: true, text: answer, notes });
      else resolve({ ok: false, error: asked || err.trim().split("\n").slice(-2).join(" ") || "Qwen stopped without an answer.", notes, needsPerson: /sign(ing)? ?in|your step|took over|password|hand (it|the space) back/i.test(asked || "") });
    });
  });
  done.stop = () => proc?.kill("SIGTERM");
  return done;
}

// For a yes/no step, one focused question: does the agent's answer mean yes?
async function decide(question, answer, notes) {
  const lead = /^\W*(yes|no)\b/i.exec(String(answer));
  if (lead) return lead[1].toLowerCase() === "yes";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${OLLAMA}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(120000),
        body: JSON.stringify({
          model: qwenModel(),
          stream: false,
          format: { type: "object", properties: { answer: { type: "string", enum: ["yes", "no"] } }, required: ["answer"] },
          options: { temperature: 0, num_ctx: 8192, num_gpu: 999 },
          keep_alive: "10m",
          messages: [{ role: "user", content: `QUESTION: ${question}\nWHAT WAS SEEN: ${answer}\n${notes?.length ? notes.join("\n") + "\n" : ""}Based only on what was seen, is the answer to the question yes or no?` }],
        }),
      });
      const data = JSON.parse((await res.json()).message?.content || "{}");
      if (data.answer === "yes" || data.answer === "no") return data.answer === "yes";
    } catch {}
  }
  return false;
}

// Turns Qwen's plain answer (and its notes) into {summary, items, passed}.
export async function structure({ step, kind, answer, notes, schema }) {
  const prompt = `A browser agent just did this step of a job:
STEP: ${step}
${kind === "if" ? "This step is a yes/no check: set passed to true for yes, false for no.\n" : ""}AGENT'S ANSWER: ${String(answer).slice(0, 9000)}
${notes?.length && String(answer).length < 1500 ? `AGENT'S NOTES:\n${notes.slice(-5).join("\n").slice(-2000)}\n` : ""}
Return JSON only. summary: one to three sentences of what was done and found. items: if the answer lists several things (jobs, results, links...), one object per entry with short string fields (for example title, location, url); otherwise an empty list. Copy facts exactly; do not invent entries.`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${OLLAMA}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(240000),
        body: JSON.stringify({
          model: qwenModel(),
          stream: false,
          // string-valued item fields: a free-form object lets the model wander and time out
          format: { ...schema, properties: { ...schema.properties, items: { type: "array", items: { type: "object", additionalProperties: { type: "string" } } } } },
          options: { temperature: 0, num_ctx: 8192, num_gpu: 999, num_predict: 4000 },
          keep_alive: "10m",
          messages: [{ role: "user", content: prompt }],
        }),
      });
      const data = JSON.parse((await res.json()).message?.content || "{}");
      if (typeof data.summary !== "string" || !data.summary.trim()) throw new Error("no summary");
      const items = Array.isArray(data.items)
        ? data.items.filter((o) => o && typeof o === "object").map((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v ?? "")])))
        : [];
      return { summary: data.summary.trim(), items, passed: kind === "if" ? await decide(step, answer, notes) : undefined };
    } catch {}
  }
  // keep the plain answer if the structured one never fit
  return { summary: String(answer).slice(0, 600), items: [], passed: kind === "if" ? /^\s*(yes|true)\b/i.test(answer) : undefined };
}
