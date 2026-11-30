import { ChoicePicker } from "./ChoicePicker";
import { ModelPicker } from "./ModelPicker";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useChunkedStreaming } from "../lib/streamingPreference";
import { useStreamedText } from "../lib/useStreamedText";
import type {
  Channel,
  Message,
  ModelInfo,
  Profile,
  Run,
  ReasoningEffort,
  RunnerId,
  RunnerInstallationView,
} from "@vektor/shared";
import { spokenText } from "@vektor/shared";
import type { ApiClient } from "../lib/api";
import { ContextComposer } from "./ContextComposer";
import { WorkspaceTabs } from "./WorkspaceTabs";
import { MessageAttachments } from "./Attachments";
import { RunTimeline } from "./RunTimeline";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";
import { MessageActivity, RunContent, RunFailure } from "./MessageActivity";
import type { LiveRun } from "../lib/live";
import { CallMe } from "./CallMe";
import { ErrorNotice, Notice } from "./Notice";

interface ChatViewProps {
  queuedMessages?: ReactNode;
  reasoning?: ReasoningEffort;
  onReasoningChange?: (value: ReasoningEffort) => void;
  models?: ModelInfo[];
  onModelChange?: (model: string) => void;
  onExecutionSettings?: (section: "terminal" | "browser", runner?: RunnerId) => void;
  activeRunCount?: number;
  emergencyStopped?: boolean;
  client: ApiClient;
  lastRun: Run | null;
  channel: Channel | null;
  profile: Profile | null;
  messages: Message[];
  live: LiveRun | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  onDismissError?: () => void;
  onSend: (
    content: string,
    attachmentIds: string[],
    allowTruncation: boolean,
    runner?: RunnerId,
    resumeFromRunId?: string,
    mcpContextIds?: string[],
  ) => Promise<void>;
  onStop: () => void;
  onRetry: (runId: string) => void;
  onLoadMore: () => void;
}

function MessageRow({
  message,
  client,
  onRetry,
  retryDisabled,
  onSpeak,
  speaking,
}: {
  message: Message;
  client: ApiClient;
  onRetry: (runId: string) => void;
  retryDisabled: boolean;
  onSpeak?: () => void;
  speaking: boolean;
}) {
  const isUser = message.role === "user";

  const failed = message.status === "failed";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={isUser ? "message-user max-w-[80%]" : "message-assistant"}>
        {isUser ? (
          <p className="whitespace-pre-wrap">{message.content}</p>
        ) : (
          <>
            {message.runId ? (
              <MessageActivity
                client={client}
                runId={message.runId}
                content={message.content}
                failed={failed}
              />
            ) : message.content ? (
              <Markdown>{message.content}</Markdown>
            ) : null}
            {!message.content && !message.runId && !failed ? (
              <p className="text-sm italic text-slate-500">No output.</p>
            ) : null}
            {failed && !message.runId ? <RunFailure /> : null}
            {message.status === "cancelled" ? (
              <p className="message-status">
                <Icon name="stop" /> Stopped before finishing
              </p>
            ) : null}
            {message.status !== "complete" &&
            message.status !== "failed" &&
            message.status !== "cancelled" ? (
              <p className="message-status">{message.status}</p>
            ) : null}
          </>
        )}
        {message.attachments.length ? (
          <MessageAttachments files={message.attachments} client={client} />
        ) : null}
        {!isUser && (message.runId || onSpeak) ? (
          <div className="message-actions">
            {message.runId ? (
              <button
                type="button"
                className="message-action"
                disabled={retryDisabled}
                onClick={() => onRetry(message.runId!)}
              >
                <Icon name="refresh" /> {failed ? "Try again" : "Regenerate"}
              </button>
            ) : null}
            {onSpeak ? (
              <button type="button" className="message-action" onClick={onSpeak}>
                <Icon name={speaking ? "stop" : "volume"} />
                {speaking ? "Stop reading" : "Read aloud"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function ChatView({
  queuedMessages,
  reasoning = "auto",
  onReasoningChange,
  models = [],
  onModelChange,
  onExecutionSettings,
  activeRunCount = 0,
  emergencyStopped = false,
  client,
  lastRun,
  channel,
  profile,
  messages,
  live,
  loading,
  loadingMore,
  hasMore,
  error,
  onDismissError,
  onSend,
  onStop,
  onRetry,
  onLoadMore,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const runnerModels = useRef<Record<string, string>>({});
  const [runnerOverride, setRunnerOverride] = useState<RunnerId | undefined>();
  const [availableRunners, setAvailableRunners] = useState<RunnerInstallationView[]>([]);
  const [runnerError, setRunnerError] = useState("");
  const [speaking, setSpeaking] = useState<string | null>(null);
  const [speechError, setSpeechError] = useState("");
  const speech = useRef<SpeechSynthesisUtterance | null>(null);
  const canSpeak = !!window.speechSynthesis && typeof SpeechSynthesisUtterance === "function";
  useEffect(() => {
    setSpeaking(null);
    setSpeechError("");
    return () => {
      if (!speech.current) return;
      speech.current = null;
      window.speechSynthesis?.cancel();
    };
  }, [channel?.id]);

  function readMessage(message: Message) {
    speech.current = null;
    window.speechSynthesis.cancel();
    setSpeaking(null);
    setSpeechError("");
    if (speaking === message.id) return;
    const text = spokenText(message.content);
    if (!text) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = () => {
      if (speech.current === utterance) {
        speech.current = null;
        setSpeaking(null);
      }
    };
    utterance.onerror = () => {
      if (speech.current === utterance) {
        speech.current = null;
        setSpeaking(null);
        setSpeechError("This device could not read the reply aloud.");
      }
    };
    speech.current = utterance;
    setSpeaking(message.id);
    window.speechSynthesis.speak(utterance);
  }
  useEffect(() => {
    runnerModels.current = {};
    setRunnerOverride(undefined);
    setRunnerError("");
  }, [channel?.id, profile?.id]);
  const effectiveRunner = runnerOverride ?? profile?.runner ?? "native";
  const [mcpToolbarTarget, setMcpToolbarTarget] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    let active = true;
    void client
      .runnerSetup()
      .then((setup) => {
        if (active) setAvailableRunners(setup.installations);
      })
      .catch((error) => {
        if (active)
          setRunnerError(error instanceof Error ? error.message : "Runner setup unavailable.");
      });
    return () => {
      active = false;
    };
  }, [client, profile?.id]);
  const [contextTarget, setContextTarget] = useState<HTMLDivElement | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextTab, setContextTab] = useState<string>("context");
  const toggleTab = (tab: "context" | "git") => {
    if (!contextOpen) {
      setContextOpen(true);
      setContextTab(tab);
      return;
    }
    if (contextTab !== tab) setContextTab(tab);
    else setContextOpen(false);
  };
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const desktop = window.matchMedia("(min-width: 1101px)");
    const updateContext = () => {
      if (!desktop.matches) setContextOpen(false);
    };
    desktop.addEventListener("change", updateContext);
    return () => desktop.removeEventListener("change", updateContext);
  }, []);
  const chunkedStreaming = useChunkedStreaming();
  const liveText = useStreamedText(live, chunkedStreaming);
  const liveLength = live?.tools.length ?? 0;

  useEffect(() => {
    scrollRef.current?.scrollTo?.({ top: scrollRef.current.scrollHeight, behavior: "auto" });
  }, [messages.length, liveText.length, liveLength, live?.phase]);

  if (!channel || !profile) {
    return (
      <div className="chat-empty">
        <div className="max-w-md">
          <span className="chat-welcome-icon mx-auto">
            <Icon name="chat" />
          </span>
          <p className="mt-4 text-xs font-semibold tracking-wide text-accent-300">
            No conversation selected
          </p>
          <h2>What would you like to work on?</h2>
          <p>Choose New chat in the sidebar to start a conversation with your assistant.</p>
        </div>
      </div>
    );
  }

  const busy = live !== null && live.status === "running";

  return (
    <section className="chat-workspace">
      <header className="chat-header flex items-center border-b">
        <div className="chat-title min-w-0">
          <h1 className="truncate">
            {channel.kind === "channel" ? <span className="mr-1 text-slate-500">#</span> : null}
            {channel.name}
          </h1>
          <p className="truncate">
            {channel.topic || (channel.kind === "dm" ? "Conversation" : "Channel conversation")}
          </p>
        </div>
        <div className="chat-header-actions">
          <div
            className="chat-profile flex min-w-0 items-center"
            title="Assistant profile for this conversation"
          >
            <span
              className="rounded-full"
              style={{ backgroundColor: `var(--profile-${profile.color})` }}
            />
            <span className="truncate">{profile.name}</span>
          </div>
          <button
            type="button"
            className="header-control"
            onClick={() => onExecutionSettings?.("terminal", effectiveRunner)}
            aria-label="Terminal settings"
            title="Terminal settings"
          >
            <Icon name="terminal" />
            <span className="header-control-label">Terminal</span>
          </button>
          <ChoicePicker
            label="Runner for this message"
            className="runner-picker"
            prefix={<Icon name="terminal" />}
            value={runnerOverride ?? "profile"}
            options={[
              { value: "profile", label: `Profile runner · ${profile.runner ?? "native"}` },
              { value: "native", label: "OpenRouter · this message" },
              { value: "codex", label: "Codex · this message" },
              ...availableRunners
                .filter((entry) => entry.id.startsWith("acp:"))
                .map((entry) => ({
                  value: entry.id,
                  label: `${entry.name} · ${entry.enabled ? "enabled" : "disabled"}`,
                })),
            ]}
            onChange={(value) => {
              const nextRunner = value === "profile" ? (profile.runner ?? "native") : value;
              if (nextRunner !== effectiveRunner) {
                runnerModels.current[effectiveRunner] = profile.model;
                const model =
                  runnerModels.current[nextRunner] ??
                  (nextRunner !== "native" ? "agent-default" : profile.model);
                if (model !== profile.model) onModelChange?.(model);
              }
              setRunnerOverride(value === "profile" ? undefined : (value as RunnerId));
            }}
          />
          <div className="mcp-toolbar-target" ref={setMcpToolbarTarget} />
          <span className="header-divider" aria-hidden="true" />
          <button
            type="button"
            className="header-control"
            onClick={() => onExecutionSettings?.("browser")}
            aria-label="Browser settings"
            title="Browser settings"
          >
            <Icon name="browser" />
            <span className="header-control-label">Browser</span>
          </button>
          <button
            type="button"
            className="header-control"
            aria-label="Show context"
            aria-controls="workspace-context"
            aria-expanded={contextOpen && contextTab === "context"}
            onClick={() => toggleTab("context")}
          >
            <Icon name="panel" />
            <span className="header-control-label">Context</span>
          </button>
          <button
            type="button"
            className="header-control"
            aria-label="Show git changes"
            aria-controls="workspace-context"
            aria-expanded={contextOpen && contextTab === "git"}
            onClick={() => toggleTab("git")}
          >
            <Icon name="branch" />
            <span className="header-control-label">Git</span>
          </button>
        </div>
      </header>
      <div className="chat-layout">
        <div className="chat-main">
          <div ref={scrollRef} className="chat-scroll" role="log" aria-label="Conversation">
            {hasMore ? (
              <div className="chat-column mb-6 text-center">
                <button
                  type="button"
                  onClick={onLoadMore}
                  disabled={loadingMore}
                  className="load-earlier disabled:opacity-40"
                >
                  {loadingMore ? "Loading…" : "Load earlier messages"}
                </button>
              </div>
            ) : null}

            {loading ? (
              <div className="chat-column space-y-4" aria-hidden="true">
                <div className="message-skeleton ml-auto h-11 w-1/2" />
                <div className="message-skeleton h-24 w-5/6" />
                <div className="message-skeleton ml-auto h-11 w-2/5" />
              </div>
            ) : messages.length === 0 && !live ? (
              <div className="chat-welcome">
                <span className="chat-welcome-icon">
                  <Icon name="sparkle" />
                </span>
                <h2>What can I help you with?</h2>
                <p>Ask a question, plan something, or give Vektor a task.</p>
              </div>
            ) : (
              <div className="chat-column flex flex-col gap-8">
                {messages.map((message) => (
                  <MessageRow
                    key={message.id}
                    message={message}
                    client={client}
                    onRetry={onRetry}
                    retryDisabled={busy || emergencyStopped}
                    onSpeak={
                      canSpeak && message.role === "assistant" && message.content.trim()
                        ? () => readMessage(message)
                        : undefined
                    }
                    speaking={speaking === message.id}
                  />
                ))}

                {live ? (
                  <div className="flex justify-start">
                    <div className="message-assistant">
                      <div className="live-status" data-status={live.status}>
                        <span role="status">
                          {live.status === "running"
                            ? live.phase === "thinking"
                              ? "Thinking…"
                              : live.phase === "tools"
                                ? "Using tools…"
                                : "Responding…"
                            : live.status === "failed"
                              ? "Failed"
                              : live.status === "cancelled"
                                ? "Stopped"
                                : "Done"}
                        </span>
                      </div>

                      <RunContent live={live} chunked={chunkedStreaming} />
                      {!liveText && !live.blocks.length && live.status === "running" ? (
                        <p className="flex items-center gap-2 text-sm text-slate-500">
                          <span className="typing-dots" aria-hidden="true">
                            <span />
                            <span />
                            <span />
                          </span>
                          Preparing response…
                        </p>
                      ) : null}
                      {live.status === "failed" ? <RunFailure error={live.error} /> : null}

                      {live.usage ? (
                        <p className="mt-3 text-xs text-slate-500">
                          {live.usage.totalTokens} tokens
                          {live.usage.costUsd !== undefined
                            ? ` · $${live.usage.costUsd.toFixed(4)}`
                            : ""}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {error || speechError || runnerError ? (
            <div className="chat-notice">
              {error ? <ErrorNotice error={error} onDismiss={onDismissError} /> : null}
              {!error && runnerError ? (
                <ErrorNotice
                  compact
                  title="Agent runners couldn't be loaded"
                  error={runnerError}
                  onDismiss={() => setRunnerError("")}
                />
              ) : null}
              {!error && speechError ? (
                <Notice tone="warning" compact onDismiss={() => setSpeechError("")}>
                  {speechError}
                </Notice>
              ) : null}
            </div>
          ) : null}

          <div className="chat-composer">
            {queuedMessages}
            <ContextComposer
              modelControls={
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <ModelPicker
                    key={`${channel.id}:${effectiveRunner}`}
                    client={client}
                    runner={effectiveRunner}
                    model={profile.model}
                    models={effectiveRunner === "native" ? models : []}
                    onChange={onModelChange}
                    reasoning={reasoning}
                    onReasoningChange={onReasoningChange}
                  />
                  <CallMe
                    key={channel.id}
                    client={client}
                    channelId={channel.id}
                    disabled={busy || emergencyStopped}
                    selection={{
                      runner: effectiveRunner,
                      profileId: profile.id,
                      model: profile.model,
                      reasoning,
                    }}
                  />
                </div>
              }
              mcpToolbarTarget={mcpToolbarTarget}
              contextTarget={contextTarget}
              activeRunCount={activeRunCount}
              key={channel.id}
              client={client}
              channel={channel}
              profile={{ ...profile, runner: effectiveRunner }}
              busy={busy}
              executionStopped={emergencyStopped}
              historyVersion={messages.length}
              lastRun={lastRun}
              runtimeContext={live?.runId === lastRun?.id ? live?.context : undefined}
              onSend={async (content, attachments, allowTruncation, mcpContextIds) => {
                await onSend(
                  content,
                  attachments,
                  allowTruncation,
                  runnerOverride,
                  undefined,
                  mcpContextIds,
                );
              }}
              onStop={onStop}
            />
          </div>
        </div>
        <aside
          id="workspace-context"
          className="workspace-context"
          aria-label="Workspace context"
          hidden={!contextOpen}
        >
          <WorkspaceTabs
            client={client}
            activeTab={contextTab}
            onSelect={setContextTab}
            onClose={() => setContextOpen(false)}
          >
            <RunTimeline
              key={channel.id}
              client={client}
              channelId={channel.id}
              version={messages.length}
              onRetry={onRetry}
            />
            <div ref={setContextTarget} />
          </WorkspaceTabs>
        </aside>
      </div>
    </section>
  );
}
