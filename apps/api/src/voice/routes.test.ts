import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { getSetting } from "@vektor/db";
import { buildApp } from "../app.js";
import { bootstrapStorage } from "../bootstrap.js";
import { loadConfig } from "../config.js";
import type { ChatProvider, ChatRequest } from "../providers/types.js";

it("authenticates the outbound conversation, reuses the runner context, and deduplicates speech callbacks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vektor-voice-"));
  const accessToken = "vektor-fixture-access-token";
  const authToken = "a".repeat(32);
  const sid = `CA${"b".repeat(32)}`;
  const headers = { authorization: `Bearer ${accessToken}` };
  const settings = {
    accountSid: `AC${"c".repeat(32)}`,
    from: "+61412345678",
    to: "+61487654321",
    publicOrigin: "https://vektor.example",
    authToken,
  };
  const config = loadConfig({
    NODE_ENV: "test",
    VEKTOR_DATA_DIR: directory,
    VEKTOR_WEB_DIST: join(directory, "no-web"),
    VEKTOR_ACCESS_TOKEN: accessToken,
  });
  const storage = bootstrapStorage(config);
  let requestBody: URLSearchParams | undefined;
  const voiceFetch: typeof fetch = async (input, init) => {
    expect(String(input)).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${settings.accountSid}/Calls.json`,
    );
    requestBody = init?.body as URLSearchParams;
    return Response.json({ sid }, { status: 201 });
  };
  const turns: ChatRequest[] = [];
  const provider: ChatProvider = {
    kind: "openrouter",
    async *streamChat(request) {
      turns.push(request);
      yield { type: "text.delta", text: "Here is a **reply** with <tags> & text." };
      yield { type: "finish", reason: "stop" };
    },
  };
  const app = await buildApp({ config, storage, provider, voiceFetch, logger: false });
  async function hook(url: string, params: Record<string, string> = {}, token = authToken) {
    const form = { CallSid: sid, ...params };
    const source = Object.entries(form)
      .sort(([a], [b]) => a.localeCompare(b))
      .reduce((input, [key, value]) => input + key + value, url);
    return app.inject({
      method: "POST",
      url: new URL(url).pathname,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": createHmac("sha1", token).update(source).digest("base64"),
      },
      payload: new URLSearchParams(form).toString(),
    });
  }
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/channels",
      headers,
      payload: { name: "Voice conversation" },
    });
    expect(created.statusCode, created.payload).toBe(201);
    const { channel } = created.json();
    const endpoint = `/api/channels/${channel.id}/call`;
    expect((await app.inject({ method: "POST", url: endpoint, payload: {} })).statusCode).toBe(401);
    const saved = await app.inject({
      method: "PUT",
      url: "/api/voice",
      headers,
      payload: settings,
    });
    expect(saved.statusCode, saved.payload).toBe(200);
    expect(saved.payload).not.toContain(authToken);
    expect(JSON.stringify(getSetting(storage.db, "voice.twilio"))).not.toContain(authToken);
    const dial = await app.inject({
      method: "POST",
      url: endpoint,
      headers,
      payload: { runner: "native", model: "fixture/model" },
    });
    expect(dial.statusCode, dial.payload).toBe(202);
    expect(requestBody?.get("To")).toBe(settings.to);
    expect(
      (await app.inject({ method: "POST", url: endpoint, headers, payload: {} })).statusCode,
    ).toBe(409);
    const start = requestBody!.get("Url")!;
    const accept = start.replace("/start/", "/accept/");
    const speak = (turn: number) => start.replace("/start/0", `/speak/${turn}`);
    const wait = (turn: number) => start.replace("/start/0", `/wait/${turn}`);
    expect((await hook(start, {}, "invalid-token")).statusCode).toBe(403);
    expect((await hook(start)).payload).toContain('input="dtmf"');
    expect((await hook(speak(1), { SpeechResult: "Filtered before pickup" })).payload).toContain(
      "<Hangup/>",
    );
    expect(turns).toHaveLength(0);
    expect((await hook(accept, { Digits: "1" })).payload).toContain('input="speech"');
    expect((await hook(speak(1), { SpeechResult: "What's next?" })).statusCode).toBe(200);
    await vi.waitFor(async () => {
      expect((await hook(wait(1))).payload).toContain(
        "Here is a reply with &lt;tags&gt; &amp; text.",
      );
    });
    await hook(speak(1), { SpeechResult: "What's next?" });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.model).toBe("fixture/model");
    await hook(speak(2), { SpeechResult: "And then?" });
    await vi.waitFor(async () => {
      expect((await hook(wait(2))).payload).toContain("Here is a reply");
    });
    expect(turns).toHaveLength(2);
    expect(turns[1]?.messages).toEqual(
      expect.arrayContaining([
        { role: "user", content: "What's next?" },
        { role: "assistant", content: "Here is a **reply** with <tags> & text." },
        { role: "user", content: "And then?" },
      ]),
    );
    expect(
      (await hook(requestBody!.get("StatusCallback")!, { CallStatus: "completed" })).statusCode,
    ).toBe(204);
    expect((await hook(speak(3), { SpeechResult: "After hangup" })).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/voice", headers })).json().active).toBe(false);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
