import { useEffect, useState } from "react";
import type { RunnerId, Profile, RunnerInstallationView, RunnerSetupView } from "@vektor/shared";
import type { ApiClient } from "../lib/api";
import { ErrorNotice, Notice } from "./Notice";

function InstallationCard({
  entry,
  client,
  action,
}: {
  entry: RunnerInstallationView;
  client: ApiClient;
  action: (work: () => Promise<unknown>) => Promise<void>;
}) {
  const [credential, setCredential] = useState("");
  return (
    <article className="mt-4 rounded border border-white/10 p-3 text-xs">
      <h3>
        {entry.name} · {entry.version} ·{" "}
        {entry.compatible === false
          ? "Re-verification required"
          : entry.enabled
            ? "Enabled"
            : "Disabled"}
      </h3>
      <p className="mt-1 text-slate-400">
        {entry.credentialConfigured ? "API key saved" : "API key required"}
      </p>
      <details className="mt-2 runner-diagnostics">
        <summary>Details</summary>
        <p>{entry.compatibilityReason}</p>
        <p className="break-all">
          {entry.interface} · {entry.source}
          <br />
          SHA-256: {entry.executableHash}
          <br />
          Hosts: {entry.inferenceHosts.join(", ")}
        </p>
        {entry.health ? <p>Last run: {entry.health.state}</p> : null}
      </details>
      <label className="mt-2 block">
        {entry.credentialName}
        <input
          aria-label={`Credential for ${entry.name}`}
          type="password"
          autoComplete="off"
          className="ml-2 bg-slate-950 p-2"
          value={credential}
          onChange={(event) => setCredential(event.target.value)}
          placeholder="Write-only API key"
        />
      </label>
      <div className="runner-grant mt-3 flex flex-wrap items-center gap-3">
        <button
          disabled={credential.length < 8}
          onClick={() => {
            const key = credential;
            setCredential("");
            void action(() => client.runnerCredential(entry.id, key));
          }}
        >
          Save credential
        </button>
        <button
          disabled={!entry.credentialConfigured}
          onClick={() => void action(() => client.runnerCredential(entry.id, null))}
        >
          Clear credential
        </button>
        <button
          disabled={!entry.enabled && (!entry.credentialConfigured || entry.compatible === false)}
          onClick={() => void action(() => client.enableRunner(entry.id, !entry.enabled))}
        >
          {entry.enabled ? "Disable agent" : "Enable agent"}
        </button>
        <button onClick={() => void action(() => client.removeRunner(entry.id))}>
          Remove agent
        </button>
      </div>
    </article>
  );
}
export function RunnerSetup({
  client,
  profiles = [],
  onInstallations,
}: {
  client: ApiClient;
  profiles?: Profile[];
  onInstallations?: (entries: RunnerInstallationView[]) => void;
}) {
  const [data, setData] = useState<RunnerSetupView | null>(null);
  const [connecting, setConnecting] = useState<"codex" | "opencode" | "claude" | null>(null);
  const [claudeKey, setClaudeKey] = useState("");
  const [grantSelections, setGrantSelections] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("[]");
  const [kind, setKind] = useState<"codex-app-server" | "acp-v1">("codex-app-server");
  const [query, setQuery] = useState("");
  const [discovered, setDiscovered] = useState<Array<{ name: string; command: string }>>([]);
  const [detecting, setDetecting] = useState(true);
  const [detectionError, setDetectionError] = useState("");
  const [selectedProbe, setSelectedProbe] = useState("");
  const [entryId, setEntryId] = useState("codex");
  const [hosts, setHosts] = useState("api.openai.com");
  const [credentialName, setCredentialName] = useState("OPENAI_API_KEY");
  const [trust, setTrust] = useState(false);
  useEffect(() => {
    let active = true;
    void client
      .runnerSetup()
      .then((next) => {
        if (active) {
          setData(next);
          onInstallations?.(next.installations ?? []);
        }
      })
      .catch(() => {
        /* Refresh remains available if the initial read fails. */
      });
    return () => {
      active = false;
    };
  }, [client, onInstallations]);
  async function detectExecutables() {
    setDetecting(true);
    setDetectionError("");
    try {
      setDiscovered((await client.discoverRunners()).executables);
    } catch {
      setDetectionError(
        "Couldn't check for installed agents. Use Detect executables to try again.",
      );
    } finally {
      setDetecting(false);
    }
  }
  useEffect(() => {
    let active = true;
    setDetecting(true);
    setDetectionError("");
    void (async () => client.discoverRunners())()
      .then((result) => {
        if (active) setDiscovered(result.executables);
      })
      .catch(() => {
        if (active)
          setDetectionError(
            "Couldn't check for installed agents. Use Detect executables to try again.",
          );
      })
      .finally(() => {
        if (active) setDetecting(false);
      });
    return () => {
      active = false;
    };
  }, [client]);
  async function connect(runner: "codex" | "opencode") {
    setConnecting(runner);
    setNotice("");
    await action(async () => {
      await client.connectRunner(runner);
      setNotice(`${runner === "codex" ? "Codex" : "OpenCode"} connected. Choose a profile below.`);
    });
    setConnecting(null);
  }
  async function connectClaude() {
    setConnecting("claude");
    setNotice("");
    await action(async () => {
      await client.connectClaude(claudeKey.trim() || undefined);
      setClaudeKey("");
      setNotice("Claude Code connected. Choose a profile below.");
    });
    setConnecting(null);
  }
  function useOpenCode() {
    setKind("acp-v1");
    setArgs('["acp"]');
    setEntryId("acp:opencode");
    setHosts("api.openai.com");
    setCredentialName("OPENAI_API_KEY");
    setSelectedProbe("");
    setTrust(false);
  }
  async function action(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
      const next = await client.runnerSetup();
      setData(next);
      onInstallations?.(next.installations ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Runner setup failed.");
    } finally {
      setBusy(false);
    }
  }
  const claude = data?.installations?.find((entry) => entry.id === "acp:claude-acp");
  const claudeConnected =
    claude?.enabled && claude.credentialConfigured && claude.compatible !== false;
  return (
    <section className="runner-setup rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <h2 className="text-sm font-semibold">Agent runner setup</h2>
      <p className="mt-2 text-xs text-slate-400">
        Connect an installed agent. OpenCode free models need no sign-in.
      </p>
      <div className="native-runner-grid">
        {(["codex", "opencode"] as const).map((runner) => {
          const name = runner === "codex" ? "Codex" : "OpenCode";
          const entry = data?.installations?.find(
            (item) => item.id === (runner === "codex" ? "codex" : "acp:opencode"),
          );
          const executable = discovered.find((item) => item.name === runner);
          const connected = entry?.authKind === "native-account" && entry.enabled;
          return (
            <article className="native-runner-card" key={runner}>
              <div className="flex items-center justify-between gap-2">
                <h3>{name}</h3>
                <span className={connected ? "text-emerald-300" : "text-slate-400"}>
                  {connected ? "Connected" : entry ? "Configured" : "Not connected"}
                </span>
              </div>
              <p className="text-slate-400">
                {runner === "codex"
                  ? "ChatGPT account or Codex API key"
                  : "Free models · no sign-in required"}
              </p>
              <div className="runner-executable">
                <span className="text-slate-500">Executable</span>
                {detecting ? (
                  <span>Detecting…</span>
                ) : executable ? (
                  <code title={executable.command}>{executable.command}</code>
                ) : (
                  <span className="text-slate-400">
                    {detectionError ? "Detection unavailable" : "Not found"}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || detecting || (!executable && !detectionError)}
                  onClick={() => void connect(runner)}
                >
                  {connecting === runner
                    ? "Connecting…"
                    : connected
                      ? `Reconnect ${name}`
                      : `Connect ${name}`}
                </button>
                {connected ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void action(() => client.enableRunner(entry.id, false))}
                  >
                    Disable {name}
                  </button>
                ) : null}
              </div>
              {entry ? <span className="text-slate-500">Version {entry.version}</span> : null}
            </article>
          );
        })}
        <article className="native-runner-card">
          <div className="flex items-center justify-between gap-2">
            <h3>Claude Code</h3>
            <span className={claudeConnected ? "text-emerald-300" : "text-slate-400"}>
              {claudeConnected ? "Connected" : claude ? "Configured" : "Not connected"}
            </span>
          </div>
          <p className="text-slate-400">
            Installs the verified Claude Code adapter on the backend.
          </p>
          <label className="grid gap-1">
            Anthropic API key
            <input
              className="min-w-0 rounded border border-white/10 bg-slate-950 p-2"
              type="password"
              autoComplete="off"
              value={claudeKey}
              onChange={(event) => setClaudeKey(event.target.value)}
              placeholder={claude?.credentialConfigured ? "Saved key" : undefined}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || (!claude?.credentialConfigured && claudeKey.trim().length < 8)}
              onClick={() => void connectClaude()}
            >
              {connecting === "claude"
                ? "Installing and verifying…"
                : claudeConnected
                  ? "Reconnect Claude Code"
                  : "Connect Claude Code"}
            </button>
            {claude?.enabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void action(() => client.enableRunner(claude.id, false))}
              >
                Disable Claude Code
              </button>
            ) : null}
          </div>
          {claude ? <span className="text-slate-500">Adapter version {claude.version}</span> : null}
        </article>
      </div>
      <button type="button" disabled={busy || detecting} onClick={() => void detectExecutables()}>
        {detecting ? "Detecting executables…" : "Detect executables"}
      </button>
      {detectionError ? (
        <Notice compact tone="warning" className="mt-2">
          {detectionError}
        </Notice>
      ) : null}
      <p className="mt-2 text-xs text-slate-500">
        Finds and verifies the executable on the backend machine. OpenCode supports free models
        without sign-in.
      </p>
      {notice ? (
        <p role="status" className="text-xs text-emerald-300">
          {notice}
        </p>
      ) : null}
      {error ? <ErrorNotice className="mt-2" error={error} /> : null}
      {data && profiles.length ? (
        <div className="mt-4 border-t border-white/10 pt-3 text-xs">
          <h3 className="font-semibold">Profile grants</h3>
          <p className="mt-1 text-slate-500">
            Choose an agent and allow workspace and model access. Requires Full access with
            approvals.
          </p>
          {profiles.map((profile) => {
            const grants = data.grants?.filter((grant) => grant.profileId === profile.id) ?? [];
            const selected = grantSelections[profile.id] ?? grants[0]?.runner ?? "";
            const grant = grants.find((grant) => grant.runner === selected) ?? {
              workspace: false,
              inference: false,
              runner: selected ? (selected as RunnerId) : undefined,
            };
            return (
              <div key={profile.id} className="runner-grant mt-3 flex flex-wrap items-center gap-3">
                <span>{profile.name}</span>
                <select
                  aria-label={`${profile.name} granted agent`}
                  className="rounded bg-slate-950 p-1"
                  value={grant.runner ?? ""}
                  disabled={busy}
                  onChange={(event) =>
                    setGrantSelections({ ...grantSelections, [profile.id]: event.target.value })
                  }
                >
                  <option value="">Select an agent for this profile</option>
                  {data.installations?.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                  {grant.runner &&
                  !data.installations?.some((entry) => entry.id === grant.runner) ? (
                    <option value={grant.runner}>{grant.runner} · unconfigured</option>
                  ) : null}
                </select>
                {(["workspace", "inference"] as const).map((capability) => (
                  <label key={capability}>
                    <input
                      disabled={
                        busy || !data.installations?.some((entry) => entry.id === grant.runner)
                      }
                      type="checkbox"
                      aria-label={`${profile.name} runner ${capability} access`}
                      checked={grant[capability]}
                      onChange={(event) =>
                        void action(() =>
                          client.runnerGrant(profile.id, {
                            runner: grant.runner,
                            workspace: grant.workspace,
                            inference: grant.inference,
                            [capability]: event.target.checked,
                          }),
                        )
                      }
                    />{" "}
                    {capability === "workspace" ? "Workspace" : "Model access"}
                  </label>
                ))}
              </div>
            );
          })}
        </div>
      ) : null}
      <details className="runner-advanced">
        <summary>Advanced setup</summary>
        <div className="mt-4">
          <div className="runner-actions mt-4 flex flex-wrap gap-2 text-xs">
            <button disabled={busy} onClick={() => void action(async () => {})}>
              Load setup
            </button>
            <button disabled={busy} onClick={() => void action(() => client.syncRunnerRegistry())}>
              Refresh official ACP registry
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void action(async () => setDiscovered((await client.discoverRunners()).executables))
              }
            >
              Find installed executables
            </button>
            <button disabled={busy} onClick={useOpenCode}>
              Set up OpenCode
            </button>
          </div>
          {entryId === "acp:opencode" ? (
            <p className="mt-2 text-slate-400">
              Manual OpenCode setup. Choose your provider below.
            </p>
          ) : null}
          {discovered.length ? (
            <ul className="runner-discovery mt-3 text-xs">
              {discovered.map((entry) => (
                <li key={entry.command}>
                  <button
                    onClick={() => {
                      if (entry.name === "opencode") useOpenCode();
                      setCommand(entry.command);
                    }}
                  >
                    {entry.name}: {entry.command} · Use path
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <form
            className="runner-form mt-4 grid gap-3 text-xs"
            onSubmit={(event) => {
              event.preventDefault();
              void action(async () => {
                const parsed: unknown = JSON.parse(args);
                if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string"))
                  throw new Error("Arguments must be a JSON array of strings.");
                const result = await client.probeRunner({ interface: kind, command, args: parsed });
                setSelectedProbe(result.executableHash);
              });
            }}
          >
            <label>
              Interface
              <select
                aria-label="Runner probe interface"
                className="ml-2 bg-slate-950 p-2"
                value={kind}
                onChange={(event) => setKind(event.target.value as typeof kind)}
              >
                <option value="codex-app-server">Codex app-server</option>
                <option value="acp-v1">ACP v1</option>
              </select>
            </label>
            <label>
              Installed executable path
              <input
                aria-label="Agent executable path"
                className="ml-2 bg-slate-950 p-2"
                required
                value={command}
                onChange={(event) => setCommand(event.target.value)}
                placeholder={
                  entryId === "acp:opencode" ? "/usr/local/bin/opencode" : "/usr/local/bin/codex"
                }
              />
            </label>
            {kind === "acp-v1" ? (
              <label>
                Arguments (JSON)
                <input
                  aria-label="Agent arguments"
                  className="ml-2 bg-slate-950 p-2"
                  value={args}
                  onChange={(event) => setArgs(event.target.value)}
                />
              </label>
            ) : null}
            <p className="text-slate-500">
              Checks the executable in isolation. Does not start a task.
            </p>
            <button
              className="justify-self-start rounded border border-white/10 p-2"
              disabled={busy || !command.startsWith("/")}
            >
              Probe installed agent
            </button>
          </form>
          {data?.probes.map((probe) => (
            <article
              key={`${probe.command}:${probe.interface}`}
              className="mt-3 border-t border-white/10 pt-3 text-xs"
            >
              <p>
                {probe.agent?.name} {probe.agent?.version} · {probe.interface} · Handshake
                compatible; verification and enablement are separate
              </p>
              <p className="mt-1 break-all font-mono text-slate-500">
                {probe.command}
                <br />
                SHA-256 {probe.executableHash}
              </p>
              <button
                disabled={busy}
                className="mt-2"
                onClick={() => void action(() => client.removeRunnerProbe(probe.executableHash))}
              >
                Remove probe record
              </button>
            </article>
          ))}
          {data?.probes.length ? (
            <form
              className="runner-form mt-4 grid gap-3 border-t border-white/10 pt-4 text-xs"
              onSubmit={(event) => {
                event.preventDefault();
                void action(() =>
                  client.configureRunner({
                    id: entryId,
                    executableHash: selectedProbe,
                    inferenceHosts: hosts
                      .split(",")
                      .map((value) => value.trim())
                      .filter(Boolean),
                    credentialName,
                    ...(entryId === "codex" && trust ? { trustLocalCodex: true as const } : {}),
                  }),
                );
              }}
            >
              <h3 className="font-semibold">Verify an agent or upgrade its pinned executable</h3>
              <label>
                Probe
                <select
                  aria-label="Executable to verify"
                  value={selectedProbe}
                  onChange={(event) => setSelectedProbe(event.target.value)}
                  className="ml-2 max-w-full bg-slate-950 p-2"
                >
                  <option value="">Select a probe</option>
                  {data.probes.map((probe) => (
                    <option
                      key={`${probe.executableHash}:${probe.interface}`}
                      value={probe.executableHash}
                    >
                      {probe.agent?.name} {probe.agent?.version} · {probe.interface} ·{" "}
                      {probe.executableHash.slice(0, 12)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Registry entry
                <select
                  aria-label="Agent registry identity"
                  className="ml-2 bg-slate-950 p-2"
                  value={entryId}
                  onChange={(event) => {
                    setEntryId(event.target.value);
                    setTrust(false);
                  }}
                >
                  <option value="codex">Codex · managed app-server</option>
                  {!data.registry?.agents.some((entry) => entry.id === "opencode") &&
                  entryId === "acp:opencode" ? (
                    <option value="acp:opencode">OpenCode · refresh registry to verify</option>
                  ) : null}
                  {data.registry?.agents
                    .filter((entry) => !["codex-acp", "claude-acp"].includes(entry.id))
                    .map((entry) => (
                      <option key={entry.id} value={`acp:${entry.id}`}>
                        {entry.name} {entry.version}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Inference hosts (comma separated)
                <input
                  aria-label="Agent inference hosts"
                  className="ml-2 bg-slate-950 p-2"
                  value={hosts}
                  onChange={(event) => setHosts(event.target.value)}
                />
              </label>
              <label>
                Credential type
                <select
                  aria-label="Agent credential type"
                  className="ml-2 bg-slate-950 p-2"
                  value={credentialName}
                  onChange={(event) => setCredentialName(event.target.value)}
                >
                  {[
                    "OPENAI_API_KEY",
                    "OPENROUTER_API_KEY",
                    "OPENCODE_API_KEY",
                    "ANTHROPIC_API_KEY",
                    "AMP_API_KEY",
                    "MISTRAL_API_KEY",
                  ].map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              </label>
              {entryId === "codex" ? (
                <label>
                  <input
                    type="checkbox"
                    checked={trust}
                    onChange={(event) => setTrust(event.target.checked)}
                  />{" "}
                  I verified this local Codex executable and approve pinning the displayed hash.
                  Supported versions are Codex 0.166.0 and 0.169.0.
                </label>
              ) : (
                <p className="text-slate-400">
                  Checks the installed binary against the official registry.
                </p>
              )}
              <p className="text-slate-500">
                Manual installations stay disabled until credentials are saved and the agent is
                enabled.
              </p>
              <button
                disabled={busy || !selectedProbe || (entryId === "codex" && !trust)}
                className="justify-self-start rounded border border-white/10 p-2"
              >
                Verify and add agent
              </button>
            </form>
          ) : null}
          {data?.installations
            ?.filter((entry) => entry.authKind !== "native-account")
            .map((entry) => (
              <InstallationCard
                key={`${entry.id}:${entry.executableHash}`}
                entry={entry}
                client={client}
                action={action}
              />
            ))}
          {data?.registry ? (
            <div className="mt-4 text-xs">
              <p className="text-slate-400">
                Official registry snapshot · {new Date(data.registry.checkedAt).toLocaleString()}
              </p>
              <p className="mt-1 text-slate-500">Unverified agents cannot run.</p>
              <input
                aria-label="Search ACP registry"
                className="mt-2 w-full bg-slate-950 p-2"
                placeholder="Search registry"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <ul className="runner-registry mt-3 max-h-80 overflow-auto">
                {data.registry.agents
                  .filter((agent) =>
                    `${agent.name} ${agent.id} ${agent.authors.join(" ")}`
                      .toLowerCase()
                      .includes(query.toLowerCase()),
                  )
                  .map((agent) => {
                    const installed = data.installations?.find(
                      (entry) =>
                        entry.id === `acp:${agent.id}` ||
                        (agent.id === "codex-acp" && entry.id === "codex"),
                    );
                    return (
                      <li key={agent.id}>
                        <p>
                          {agent.name} · {agent.version} ·{" "}
                          {installed
                            ? installed.enabled
                              ? "Verified / enabled"
                              : "Verified / disabled"
                            : "Unverified / unavailable"}
                        </p>
                        <p className="text-slate-500">
                          {agent.authors.join(", ")} · {agent.description}
                        </p>
                      </li>
                    );
                  })}
              </ul>
            </div>
          ) : null}
        </div>
      </details>
    </section>
  );
}
