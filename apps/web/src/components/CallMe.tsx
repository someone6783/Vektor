import { useEffect, useState } from "react";
import type { PhoneCallInput } from "@vektor/shared";
import type { ApiClient } from "../lib/api";
import { Icon } from "./Icon";
import { ErrorNotice } from "./Notice";

export function CallMe({
  client,
  channelId,
  selection,
  disabled,
}: {
  client: ApiClient;
  channelId: string;
  selection: PhoneCallInput;
  disabled: boolean;
}) {
  const [configured, setConfigured] = useState(false);
  const [active, setActive] = useState(false);
  const [dialing, setDialing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    const refresh = async () => {
      try {
        const status = await client.phoneStatus();
        if (!mounted) return;
        setConfigured(!!status.settings);
        setActive(status.active);
      } catch {
        // Phone controls are optional on older backends.
      }
    };
    void refresh();
    const timer = active ? window.setInterval(() => void refresh(), 3000) : undefined;
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [client, active]);

  async function dial() {
    setDialing(true);
    setError("");
    try {
      await client.callMe(channelId, selection);
      setActive(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not request a call.");
    } finally {
      setDialing(false);
    }
  }

  if (!configured) return null;
  return (
    <>
      <button
        className="message-action"
        type="button"
        disabled={disabled || dialing || active}
        onClick={() => void dial()}
        title="Call my configured phone number"
      >
        <Icon name="phone" />{" "}
        {dialing ? "Requesting call…" : active ? "Call in progress" : "Call me"}
      </button>
      {error ? (
        <ErrorNotice
          compact
          className="w-full"
          title="Couldn't start the call"
          error={error}
          onDismiss={() => setError("")}
        />
      ) : null}
    </>
  );
}
