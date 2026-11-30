import {
  createMessage,
  createRun,
  getActiveRun,
  getChannel,
  getProfile,
  linkMessageAttachments,
  listProfiles,
  type VektorDatabase,
} from "@vektor/db";
import type { SendMessageInput } from "@vektor/shared";
import { AttachmentError } from "./attachments/extract.js";
import { checkContextBudget, type ContextService } from "./context.js";
import { conversationProfile } from "./conversation-execution.js";
import { RuntimeError } from "./runtime/terminal.js";
import type { RunManager } from "./runs/run-manager.js";

export async function startConversationTurn(
  db: VektorDatabase,
  runManager: RunManager,
  context: ContextService,
  channelId: string,
  input: SendMessageInput,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  runManager.assertCanStart();
  const channel = getChannel(db, channelId);
  if (!channel) throw new RuntimeError("Channel not found.", 404, "not_found");
  if (getActiveRun(db, channelId))
    throw new RuntimeError("A run is already active in this channel.", 409, "run_active");

  const profileId = input.profileId ?? channel.profileId ?? listProfiles(db)[0]?.id;
  if (!profileId)
    throw new RuntimeError("Create a profile before sending a message.", 409, "no_profile");

  const profile = getProfile(db, profileId);
  if (!profile || profile.archivedAt !== null)
    throw new RuntimeError("The selected profile is not available.", 400, "invalid_profile");

  const runner = input.runner ?? profile.runner ?? "native";
  runManager.assertRunner(runner, conversationProfile(db, channelId, profile));
  runManager.validateResume(runner, profile.id, channelId, input.resumeFromRunId);
  if (runner !== "native" && input.reasoning && input.reasoning !== "auto")
    throw new AttachmentError(
      "Explicit reasoning overrides are not supported by this runner adapter. Select Auto.",
      409,
    );
  const model = input.model ?? profile.model;
  const prepared = await context.prepare(channelId, input, profileId);
  if (!input.content.trim() && !prepared.attachments.length && !input.mcpContextIds?.length)
    throw new AttachmentError("Write a message or include an attachment before sending.");
  checkContextBudget(prepared.estimate, input.allowTruncation);
  const chatMessages = await context.messages(prepared);
  runManager.validateRunnerContext(runner, chatMessages);
  signal?.throwIfAborted();
  runManager.assertCanStart();
  if (getActiveRun(db, channelId))
    throw new RuntimeError("A run is already active in this channel.", 409, "run_active");

  const latestProfile = getProfile(db, profileId);
  if (!latestProfile || latestProfile.archivedAt !== null)
    throw new AttachmentError("The selected profile is no longer available.", 409);
  runManager.assertRunner(runner, conversationProfile(db, channelId, latestProfile));
  runManager.validateMcpContext(profileId, prepared.estimate);
  const message = createMessage(db, {
    channelId,
    role: "user",
    content: input.content,
  });
  linkMessageAttachments(
    db,
    message.id,
    prepared.attachments.map((file) => file.id),
  );

  const run = createRun(db, {
    channelId,
    profileId,
    userMessageId: message.id,
    model,
    runner,
    context: prepared.estimate,
    terminalMode: prepared.profile.terminalMode,
  });

  runManager.start({
    run,
    resumeFromRunId: input.resumeFromRunId,
    profile: prepared.profile,
    messages: chatMessages,
  });

  return { message, run };
}
