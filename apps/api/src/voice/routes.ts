import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  appendAudit,
  getActiveRun,
  getAssistantMessageForRun,
  getChannel,
  getProfile,
  getRun,
  listProfiles,
  type VektorDatabase,
} from "@vektor/db";
import {
  phoneCallInputSchema,
  phoneSettingsInputSchema,
  spokenText,
  type PhoneCallInput,
} from "@vektor/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { conversationProfile } from "../conversation-execution.js";
import { startConversationTurn } from "../conversation-turn.js";
import type { ContextService } from "../context.js";
import type { RunManager } from "../runs/run-manager.js";
import { RuntimeError } from "../runtime/terminal.js";
import type { PhoneSettings, TwilioSettings } from "./settings.js";

const WEBHOOK = "/voice/twilio";
const CALL_SECONDS = 300;
const TERMINAL_CALL_STATUSES = ["completed", "busy", "failed", "no-answer", "canceled"];
const callSid = z.string().regex(/^CA[a-f\d]{32}$/i);
const callback = z.object({
  id: z.string().uuid(),
  step: z.enum(["start", "accept", "speak", "wait", "status"]),
  turn: z.coerce.number().int().min(0).max(50),
});
type Step = z.infer<typeof callback>["step"];
type Call = {
  id: string;
  sid?: string;
  channelId: string;
  selection: PhoneCallInput;
  settings: TwilioSettings;
  controller: AbortController;
  expiry: ReturnType<typeof setTimeout>;
  accepted: boolean;
  turn?: { index: number; startedAt: number; runId?: string; failed?: boolean };
};

function escapeXml(value: string) {
  return value
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
const say = (text: string) => `<Say>${escapeXml(text)}</Say>`;
const end = (text: string) => say(text) + "<Hangup/>";
const callbackUrl = (call: Call, step: Step, turn = 0) =>
  `${call.settings.publicOrigin}${WEBHOOK}/${call.id}/${step}/${turn}`;

function validSignature(
  url: string,
  body: URLSearchParams,
  token: string,
  signature: string | undefined,
) {
  if (!signature) return false;
  const signed = [...new Set(body.keys())].sort().reduce(
    (result, key) =>
      result +
      [...new Set(body.getAll(key))]
        .sort()
        .map((value) => key + value)
        .join(""),
    url,
  );
  const expected = createHmac("sha1", token).update(signed).digest("base64");
  const received = Buffer.from(signature);
  return received.length === expected.length && timingSafeEqual(received, Buffer.from(expected));
}

function listen(call: Call, index: number, text: string) {
  if (index > 50) return end(text);
  return (
    `<Gather input="speech" action="${escapeXml(callbackUrl(call, "speak", index))}" method="POST" speechTimeout="auto" timeout="8">${say(text)}</Gather>` +
    end("I did not hear anything. Goodbye.")
  );
}

async function requestCall(call: Call, fetcher: typeof fetch): Promise<string> {
  const { accountSid, authToken, from, to } = call.settings;
  const response = await fetcher(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`,
    {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        From: from,
        To: to,
        Url: callbackUrl(call, "start"),
        Method: "POST",
        StatusCallback: callbackUrl(call, "status"),
        StatusCallbackMethod: "POST",
        StatusCallbackEvent: "completed",
        Timeout: "25",
        TimeLimit: String(CALL_SECONDS),
      }),
      signal: AbortSignal.any([call.controller.signal, AbortSignal.timeout(12_000)]),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Twilio rejected the call (${response.status}).`);
  }
  return z.object({ sid: callSid }).parse(await response.json()).sid;
}

export function registerVoiceRoutes(
  app: FastifyInstance,
  db: VektorDatabase,
  manager: RunManager,
  context: ContextService,
  settingsStore: PhoneSettings,
  fetcher = fetch,
) {
  let call: Call | undefined;
  let nextCallAt = 0;
  const status = () => ({ settings: settingsStore.publicSettings(), active: !!call });
  function closeCall(record: Call) {
    if (call !== record) return;
    clearTimeout(record.expiry);
    record.controller.abort();
    if (record.turn?.runId) manager.cancel(record.turn.runId, "call_ended");
    call = undefined;
  }

  app.addHook("preClose", async () => {
    if (call) closeCall(call);
  });
  app.get("/api/voice", async () => status());
  app.put("/api/voice", async (request) => {
    if (call) throw new RuntimeError("Wait for the current phone call to end.", 409);
    settingsStore.update(phoneSettingsInputSchema.nullable().parse(request.body));
    return status();
  });
  app.post("/api/channels/:channelId/call", async (request, reply) => {
    manager.assertCanStart();
    const { channelId } = z.object({ channelId: z.string().uuid() }).parse(request.params);
    const input = phoneCallInputSchema.parse(request.body);
    const settings = settingsStore.read();
    if (!settings) throw new RuntimeError("Set up phone calls in Settings first.", 409);
    if (call || Date.now() < nextCallAt)
      throw new RuntimeError("A call is active or was just requested. Try again shortly.", 409);
    const channel = getChannel(db, channelId);
    if (!channel || channel.archivedAt !== null)
      throw new RuntimeError("Conversation not found.", 404);
    if (getActiveRun(db, channelId))
      throw new RuntimeError("Wait for the current message to finish before calling.", 409);
    const profile = getProfile(
      db,
      input.profileId ?? channel.profileId ?? listProfiles(db)[0]?.id ?? "",
    );
    if (!profile || profile.archivedAt !== null)
      throw new RuntimeError("The selected profile is not available.", 409);
    const runner = input.runner ?? profile.runner ?? "native";
    if (runner !== "native" && input.reasoning && input.reasoning !== "auto")
      throw new RuntimeError("Choose Auto reasoning before calling with this runner.", 409);
    manager.assertRunner(runner, conversationProfile(db, channelId, profile));

    const outgoing: Call = {
      id: randomUUID(),
      channelId,
      selection: { ...input, profileId: profile.id, runner, model: input.model ?? profile.model },
      settings,
      accepted: false,
      controller: new AbortController(),
      expiry: setTimeout(() => closeCall(outgoing), (CALL_SECONDS + 45) * 1000).unref(),
    };
    call = outgoing;
    nextCallAt = Date.now() + 15_000;
    try {
      const sid = await requestCall(outgoing, fetcher);
      if (outgoing.sid && outgoing.sid !== sid) throw new Error("Call SID mismatch");
      outgoing.sid = sid;
    } catch {
      // If the request outcome is unknown, the provider may still ring. A retry
      // must be explicit and callbacks for the failed attempt cannot start a run.
      closeCall(outgoing);
      throw new RuntimeError(
        "Twilio could not confirm the call. Check your Voice settings and Twilio call logs.",
        409,
      );
    }
    appendAudit(db, "voice.call_requested", null, { channelId, runner });
    return reply.code(202).send({ requested: true });
  });

  app.register(async (webhooks) => {
    webhooks.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 24_576 },
      (_request, body, done) => done(null, new URLSearchParams(String(body))),
    );
    webhooks.post(`${WEBHOOK}/:id/:step/:turn`, async (request, reply) => {
      const route = callback.safeParse(request.params);
      const current = call;
      const form = request.body;
      if (
        !route.success ||
        !current ||
        current.id !== route.data.id ||
        !(form instanceof URLSearchParams)
      )
        return reply.code(403).send();
      const { step, turn } = route.data;
      const url = callbackUrl(current, step, turn);
      const signature = request.headers["x-twilio-signature"];
      const sid = callSid.safeParse(form.get("CallSid"));
      if (
        !sid.success ||
        (current.sid && current.sid !== sid.data) ||
        request.url !== new URL(url).pathname ||
        !validSignature(
          url,
          form,
          current.settings.authToken,
          typeof signature === "string" ? signature : undefined,
        )
      )
        return reply.code(403).send();
      current.sid = sid.data;

      if (step === "status") {
        if (TERMINAL_CALL_STATUSES.includes(form.get("CallStatus") ?? "")) closeCall(current);
        return reply.code(204).send();
      }

      const xml = (body: string) =>
        reply
          .type("text/xml; charset=utf-8")
          .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
      if (manager.stopped) {
        closeCall(current);
        return xml(end("Vektor is paused. Goodbye."));
      }
      const channel = getChannel(db, current.channelId);
      if (!channel || channel.archivedAt !== null) {
        closeCall(current);
        return xml(end("This conversation is no longer available. Goodbye."));
      }
      if (step === "start")
        return xml(
          `<Gather input="dtmf" numDigits="1" timeout="8" method="POST" action="${escapeXml(callbackUrl(current, "accept"))}">${say("This is Vektor, your AI assistant. Press one to talk.")}</Gather><Hangup/>`,
        );

      if (step === "accept") {
        if (form.get("Digits") !== "1") return xml(end("Goodbye."));
        current.accepted = true;
        return xml(
          listen(current, 1, "I'm listening. Your words and my replies will be saved in Vektor."),
        );
      }
      if (!current.accepted) return xml(end("Goodbye."));

      if (step === "speak" && turn === (current.turn?.index ?? 0) + 1) {
        const speech = form.get("SpeechResult")?.trim().slice(0, 4000);
        if (!speech) return xml(listen(current, turn, "Could you say that again?"));
        const pending: NonNullable<Call["turn"]> = { index: turn, startedAt: Date.now() };
        current.turn = pending;
        try {
          const result = await startConversationTurn(
            db,
            manager,
            context,
            current.channelId,
            {
              ...current.selection,
              content: speech,
              attachmentIds: [],
              allowTruncation: true,
            },
            current.controller.signal,
          );
          pending.runId = result.run.id;
          if (current.controller.signal.aborted) manager.cancel(result.run.id, "call_ended");
        } catch {
          pending.failed = true;
        }
      }

      const pending = current.turn;
      if (!pending || pending.index !== turn) return xml(end("This call has expired. Goodbye."));
      const run = pending.runId ? getRun(db, pending.runId) : undefined;
      if (run?.status === "completed") {
        const text = spokenText(getAssistantMessageForRun(db, run.id)?.content ?? "");
        const summary =
          text.length > 1800
            ? `${text.slice(0, 1800).replace(/\s+\S*$/, "")}. The full reply is in Vektor.`
            : text || "There is no text to read. Check Vektor for the result.";
        return xml(listen(current, turn + 1, summary));
      }
      if (pending.failed || (run && run.status !== "running"))
        return xml(
          listen(current, turn + 1, "I couldn't finish that request. Check Vektor for details."),
        );
      if (Date.now() - pending.startedAt > 90_000)
        return xml(end("That request is taking a while. Open Vektor to retry it. Goodbye."));
      return xml(
        `${step === "speak" ? say("One moment.") : ""}<Pause length="2"/><Redirect method="POST">${escapeXml(callbackUrl(current, "wait", turn))}</Redirect>`,
      );
    });
  });
}
