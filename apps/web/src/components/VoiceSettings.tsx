import { useEffect, useState } from "react";
import { phoneSettingsInputSchema, type PhoneSettingsInput } from "@vektor/shared";
import type { ApiClient } from "../lib/api";
import { ErrorNotice } from "./Notice";

const empty: PhoneSettingsInput = { accountSid: "", from: "", to: "", publicOrigin: "" };
const fields = [
  { key: "to", label: "My phone number", type: "tel", placeholder: "+61412345678" },
  { key: "from", label: "Twilio phone number", type: "tel", placeholder: "+61412345678" },
  { key: "accountSid", label: "Twilio Account SID", type: "text", placeholder: "AC…" },
  {
    key: "publicOrigin",
    label: "Public webhook origin",
    type: "url",
    placeholder: "https://voice.example.com",
  },
] as const;
const inputClass = "mt-1 w-full rounded-lg border border-white/10 bg-slate-950 px-3 py-2 text-sm";

export function VoiceSettings({ client }: { client: ApiClient }) {
  const [draft, setDraft] = useState(empty);
  const [configured, setConfigured] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void client
      .phoneStatus()
      .then(({ settings }) => {
        if (!active) return;
        setDraft(settings ?? empty);
        setConfigured(!!settings);
        setReady(true);
      })
      .catch(() => {
        if (active) setError("Phone settings are unavailable on this backend.");
      });
    return () => {
      active = false;
    };
  }, [client]);

  async function save(disconnect = false) {
    setNotice("");
    setError("");
    const settings = phoneSettingsInputSchema.safeParse({
      ...draft,
      authToken: draft.authToken || undefined,
    });
    if (!disconnect && !settings.success) {
      setError(settings.error.issues[0]?.message ?? "Check your settings.");
      return;
    }
    setBusy(true);
    try {
      const result = await client.setPhoneSettings(disconnect ? null : settings.data!);
      setDraft(result.settings ?? empty);
      setConfigured(!!result.settings);
      setNotice(
        result.settings
          ? "Saved. Choose Call me in a conversation to test."
          : "Phone calling disconnected.",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save phone settings.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <h2 className="text-sm font-semibold">Voice and phone calls</h2>
      <p className="mt-2 text-xs text-slate-400">
        Read replies aloud in supported browsers. Connect Twilio to talk to Vektor over the phone.
        Phone transcripts and replies are saved to the conversation.
      </p>
      <form
        className="mt-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset
          className="grid gap-3 text-xs text-slate-300 sm:grid-cols-2"
          disabled={!ready || busy}
        >
          {fields.map(({ key, label, type, placeholder }) => (
            <label key={key}>
              {label}
              <input
                className={inputClass}
                type={type}
                placeholder={placeholder}
                required
                value={draft[key]}
                onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
              />
            </label>
          ))}
          <label>
            Twilio Auth Token
            <input
              className={inputClass}
              type="password"
              autoComplete="off"
              required={!configured}
              placeholder={configured ? "Saved token" : undefined}
              value={draft.authToken ?? ""}
              onChange={(event) => setDraft({ ...draft, authToken: event.target.value })}
            />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <button type="submit" className="header-control">
              {busy ? "Working…" : "Save phone settings"}
            </button>
            {configured ? (
              <button type="button" className="header-control" onClick={() => void save(true)}>
                Disconnect
              </button>
            ) : null}
          </div>
        </fieldset>
        <p className="mt-3 text-xs text-slate-400">
          Forward HTTPS requests for <code>/voice/twilio/</code> to your Vektor API.
        </p>
        {error ? <ErrorNotice className="mt-2" error={error} /> : null}
        {notice ? (
          <p role="status" className="mt-2 text-xs text-slate-300">
            {notice}
          </p>
        ) : null}
      </form>
    </section>
  );
}
