import { accountSecrets } from "./native.js";
import { runnerIdSchema } from "@vektor/shared";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  appendAudit,
  deleteSetting,
  getSetting,
  listProfiles,
  setSetting,
  type VektorDatabase,
} from "@vektor/db";
import { BrowserNetwork } from "../browser/network.js";
import { encryptSecret, decryptSecret } from "../secrets.js";
import { RuntimeError } from "../runtime/terminal.js";
import { AgentCatalog, type RegistryEntry } from "./catalog.js";
import { executableHash, type ProbeResult, type RunnerSetup } from "./setup.js";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const CLAUDE_RUNNER_ID = "acp:claude-acp";
const CODEX_VERSIONS = ["0.166.0", "0.169.0"];
const platformTarget = (entry: RegistryEntry) =>
  entry.distribution.binary?.[process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64"];
export const grantSchema = z
  .object({
    runner: runnerIdSchema.optional(),
    workspace: z.boolean().default(false),
    inference: z.boolean().default(false),
  })
  .strict();
export type RunnerGrant = z.infer<typeof grantSchema>;
export const installationSchema = z.object({
  id: z.string(),
  name: z.string(),
  interface: z.enum(["codex-app-server", "acp-v1"]),
  version: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  executableHash: z.string(),
  companionHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  source: z.string(),
  sourceHash: z.string(),
  verifiedAt: z.string(),
  enabled: z.boolean(),
  inferenceHosts: z.array(z.string()),
  credentialName: z.string(),
  authKind: z.enum(["separate-api-key", "native-account"]).optional(),
});
export type Installation = z.infer<typeof installationSchema>;
export const configureRunnerSchema = z
  .object({
    id: z.string().regex(/^(codex|acp:[a-z0-9][a-z0-9._-]{0,99})$/),
    executableHash: z.string().regex(/^[a-f0-9]{64}$/),
    trustLocalCodex: z.literal(true).optional(),
    authKind: z.enum(["separate-api-key", "native-account"]).optional(),
    // A fixed host allowlist is a separate grant from browser network access.
    inferenceHosts: z
      .array(z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/))
      .min(1)
      .max(20),
    credentialName: z.enum([
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "OPENCODE_API_KEY",
      "ANTHROPIC_API_KEY",
      "AMP_API_KEY",
      "MISTRAL_API_KEY",
    ]),
  })
  .strict();

async function extractExecutable(archive: Buffer, path: string): Promise<Buffer> {
  if (path.startsWith("/") || path.split("/").includes("..") || !/^[a-zA-Z0-9_./-]+$/.test(path))
    throw new RuntimeError("Unsafe registry executable path.", 409);
  return new Promise((resolve, reject) => {
    const child = spawn(
      "/usr/bin/prlimit",
      [
        "--as=1073741824",
        "--cpu=10",
        "--fsize=536870912",
        "--",
        "/usr/bin/python3",
        "-c",
        `
import sys,tarfile
wanted=sys.argv[1].removeprefix('./')
found=None; count=0; total=0
with tarfile.open(fileobj=sys.stdin.buffer,mode='r|*') as archive:
    for member in archive:
        count+=1; total+=member.size
        if count>5000 or total>536870912: raise ValueError('archive limit')
        if member.name.removeprefix('./')==wanted:
            if found is not None or not member.isfile() or member.size>536870912: raise ValueError('invalid executable')
            found=archive.extractfile(member).read()
if not found: raise ValueError('executable missing')
sys.stdout.buffer.write(found)
`,
        path,
      ],
      { shell: false, env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 512 * 1024 * 1024) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !size || size > 512 * 1024 * 1024)
        reject(new RuntimeError("Registry archive could not be verified.", 409));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(archive);
  });
}
async function officialArchive(entry: RegistryEntry, maxBytes: number) {
  const target = platformTarget(entry);
  if (!target?.sha256)
    throw new RuntimeError(
      "This entry has no verifiable binary for this platform. Automatic package installation is unsupported.",
      409,
    );
  const timeout = entry.id === "claude-acp" ? 150_000 : 60_000;
  const signal = AbortSignal.timeout(timeout);
  const network = new BrowserNetwork({
    permissions: () => ({
      mode: "observe",
      session: "separate",
      display: "headless",
      allowedOrigins: ["*"],
      localOrigins: [],
    }),
    signal,
    requestTimeoutMs: entry.id === "claude-acp" ? timeout : undefined,
    redact: (value) => value,
  });
  let url = target.archive;
  for (let redirect = 0; redirect < 5; redirect++) {
    const response = await network.request(url, "GET", {}, undefined, maxBytes);
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
      const next = new URL(response.headers.location, url);
      if (next.protocol !== "https:")
        throw new RuntimeError("Insecure registry artifact redirect.", 409);
      url = next.href;
      continue;
    }
    if (response.status !== 200 || digest(response.body) !== target.sha256)
      throw new RuntimeError("Official artifact checksum verification failed.", 409);
    return { archive: response.body, target };
  }
  throw new RuntimeError("Too many registry artifact redirects.", 409);
}

async function officialBinary(entry: RegistryEntry): Promise<Buffer> {
  const { archive, target } = await officialArchive(entry, 128 * 1024 * 1024);
  if (/\.tar\.(gz|bz2|xz)$|\.tgz$/.test(new URL(target.archive).pathname))
    return extractExecutable(archive, target.cmd);
  if (/\.zip$/.test(new URL(target.archive).pathname))
    throw new RuntimeError("ZIP agent packages are not supported by this backend.", 409);
  return archive;
}

async function extractClaudeBundle(directory: string, archive: Buffer): Promise<void> {
  const archivePath = join(directory, "bundle.tar.gz");
  await writeFile(archivePath, archive, { mode: 0o600 });
  await promisify(execFile)(
    "/usr/bin/prlimit",
    [
      "--as=536870912",
      "--cpu=30",
      "--fsize=536870912",
      "--",
      "/usr/bin/python3",
      "-c",
      `
import os, shutil, sys, tarfile
expected = {'claude-agent-acp', 'claude'}
found = set()
total = 0
with tarfile.open(sys.argv[1], mode='r|gz') as archive:
    for index, member in enumerate(archive):
        total += member.size
        if index > 20 or total > 671088640:
            raise ValueError('Claude bundle exceeds limits')
        name = member.name.removeprefix('./')
        if name not in expected:
            continue
        if name in found or not member.isfile() or member.size == 0:
            raise ValueError('Invalid Claude executable')
        with open(name, 'xb') as output:
            shutil.copyfileobj(archive.extractfile(member), output)
        os.chmod(name, 0o500)
        found.add(name)
if found != expected:
    raise ValueError('Missing Claude executable')
`,
      archivePath,
    ],
    { cwd: directory, env: { PATH: "/usr/bin:/bin" }, timeout: 45_000 },
  );
}

export const runnerHealthSchema = z.object({
  state: z.enum(["unverified", "healthy", "authentication", "quota", "connection"]),
  failures: z.number().int().nonnegative(),
  retryAt: z.number().nonnegative(),
  checkedAt: z.string(),
});
export class RunnerInstallations {
  private readonly priorSecrets = new Set<string>();
  constructor(
    readonly db: VektorDatabase,
    private readonly dataDir: string,
    private readonly secretsKey: Buffer,
    readonly catalog = new AgentCatalog(db),
  ) {}
  compatibility(entry: Installation): { compatible: boolean; compatibilityReason: string } {
    if (entry.interface === "codex-app-server")
      return {
        compatible: CODEX_VERSIONS.includes(entry.version),
        compatibilityReason: `Local executable trust and Codex protocol pins (${CODEX_VERSIONS.join(", ")}). Effective controls are checked before each turn.`,
      };
    const current = this.catalog.snapshot()?.agents.find((agent) => `acp:${agent.id}` === entry.id);
    const compatible =
      !!current &&
      (entry.id !== CLAUDE_RUNNER_ID || !!entry.companionHash) &&
      current.version === entry.version &&
      digest(JSON.stringify(current)) === entry.sourceHash;
    return {
      compatible,
      compatibilityReason: compatible
        ? "Official archive and installed executable were verified; the executable hash is checked again before launch."
        : "Registry provenance or version changed. Explicitly re-verify this agent before running it.",
    };
  }
  health(id: string): z.infer<typeof runnerHealthSchema> {
    const parsed = runnerHealthSchema.safeParse(getSetting(this.db, `runner.health.${id}`));
    return parsed.success
      ? parsed.data
      : { state: "unverified", failures: 0, retryAt: 0, checkedAt: "" };
  }
  resetHealth(id: string): void {
    setSetting(this.db, `runner.health.${id}`, {
      state: "unverified",
      failures: 0,
      retryAt: 0,
      checkedAt: new Date().toISOString(),
    });
  }
  succeeded(id: string): void {
    setSetting(this.db, `runner.health.${id}`, {
      state: "healthy",
      failures: 0,
      retryAt: 0,
      checkedAt: new Date().toISOString(),
    });
  }
  failed(id: string, error: unknown): void {
    const failures = Math.min(10, this.health(id).failures + 1);
    const message = error instanceof Error ? error.message : "";
    const state = /authentication|credential|unauthorized/i.test(message)
      ? "authentication"
      : /quota|rate limit|usage limit/i.test(message)
        ? "quota"
        : "connection";
    setSetting(this.db, `runner.health.${id}`, {
      state,
      failures,
      retryAt: Date.now() + Math.min(60_000, 1000 * 2 ** failures),
      checkedAt: new Date().toISOString(),
    });
  }
  list(): Installation[] {
    const parsed = z
      .array(installationSchema)
      .safeParse(getSetting(this.db, "runner.installations") ?? []);
    return parsed.success
      ? parsed.data.map((entry) => ({
          ...entry,
          command: entry.command.endsWith(`/runners/${entry.executableHash}`)
            ? join(this.dataDir, "runners", entry.executableHash)
            : entry.command,
        }))
      : [];
  }
  get(id: string): Installation | undefined {
    return this.list().find((entry) => entry.id === id);
  }
  private save(entries: Installation[]) {
    setSetting(this.db, "runner.installations", entries);
  }
  companion(entry: Installation): string | undefined {
    return entry.companionHash ? join(this.dataDir, "runners", entry.companionHash) : undefined;
  }
  private async publishBinary(source: string, hash: string): Promise<string> {
    const command = join(this.dataDir, "runners", hash);
    const temporary = `${command}.${randomUUID()}.pending`;
    try {
      await copyFile(source, temporary);
      await chmod(temporary, 0o500);
      if ((await executableHash(temporary)) !== hash)
        throw new RuntimeError("Executable changed during verification.", 409);
      await rename(temporary, command);
      return command;
    } finally {
      await rm(temporary, { force: true });
    }
  }
  private async removeUnusedBinary(path: string | undefined): Promise<void> {
    if (
      path &&
      /^[a-f0-9]{64}$/.test(basename(path)) &&
      path === join(this.dataDir, "runners", basename(path)) &&
      !this.list().some((entry) => entry.command === path || this.companion(entry) === path)
    )
      await rm(path, { force: true });
  }
  async installClaude(
    setup: RunnerSetup,
    key: string,
    beforeEnable: () => Promise<void>,
  ): Promise<void> {
    if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch))
      throw new RuntimeError("Claude Code requires a Linux x64 or arm64 backend.", 409);
    const previous = this.get(CLAUDE_RUNNER_ID);
    if (!previous && this.list().length >= 20)
      throw new RuntimeError("At most twenty external agents can be configured.", 409);
    const directory = join(this.dataDir, "runners");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(directory, "claude-install-"));
    let command: string | undefined;
    let companion: string | undefined;
    try {
      const snapshot = await this.catalog.sync();
      const entry = snapshot.agents.find((item) => `acp:${item.id}` === CLAUDE_RUNNER_ID);
      if (!entry) throw new Error("Claude Code is absent from the registry");
      const { archive, target } = await officialArchive(entry, 320 * 1024 * 1024);
      const args = target.args ?? [];
      if (!["claude-agent-acp", "./claude-agent-acp"].includes(target.cmd) || args.length)
        throw new Error("Unsupported Claude Code bundle");
      await extractClaudeBundle(stage, archive);
      const source = join(stage, "claude-agent-acp");
      const claude = join(stage, "claude");
      const companionHash = await executableHash(claude);
      const probe = await setup.probe(
        { interface: "acp-v1", command: source, args },
        claude,
        false,
      );
      if (probe.agent?.version !== entry.version) throw new Error("Claude Code version mismatch");
      command = await this.publishBinary(source, probe.executableHash);
      companion = await this.publishBinary(claude, companionHash);
      await beforeEnable();
      const installation: Installation = {
        id: CLAUDE_RUNNER_ID,
        name: "Claude Code",
        version: entry.version,
        interface: "acp-v1",
        command,
        args,
        executableHash: probe.executableHash,
        companionHash,
        source: entry.repository ?? snapshot.source,
        sourceHash: digest(JSON.stringify(entry)),
        verifiedAt: new Date().toISOString(),
        enabled: false,
        inferenceHosts: ["api.anthropic.com"],
        credentialName: "ANTHROPIC_API_KEY",
        authKind: "separate-api-key",
      };
      this.save([...this.list().filter((item) => item.id !== installation.id), installation]);
      appendAudit(this.db, "runner.configured", null, {
        id: installation.id,
        source: installation.source,
        sourceHash: installation.sourceHash,
        executableHash: installation.executableHash,
        companionHash,
      });
      this.setCredential(installation.id, key);
      this.enable(installation.id, true);
      if (previous) {
        await this.removeUnusedBinary(previous.command);
        await this.removeUnusedBinary(this.companion(previous));
      }
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(
        "Claude Code could not be installed or verified on this backend.",
        409,
      );
    } finally {
      await this.removeUnusedBinary(command);
      await this.removeUnusedBinary(companion);
      await rm(stage, { recursive: true, force: true });
    }
  }
  async configure(
    input: z.infer<typeof configureRunnerSchema>,
    probes: ProbeResult[],
  ): Promise<Installation> {
    if (input.id === CLAUDE_RUNNER_ID)
      throw new RuntimeError("Use Connect Claude Code to install its verified bundle.", 409);
    if (!this.get(input.id) && this.list().length >= 20)
      throw new RuntimeError("At most twenty external agents can be configured.", 409);
    const previous = this.get(input.id);
    const probe = probes.find(
      (entry) =>
        entry.executableHash === input.executableHash &&
        entry.protocolCompatible &&
        (input.id === "codex"
          ? entry.interface === "codex-app-server"
          : entry.interface === "acp-v1"),
    );
    if (!probe?.agent)
      throw new RuntimeError("Probe the installed executable before adding it.", 409);
    if ((await executableHash(probe.command)) !== probe.executableHash)
      throw new RuntimeError("Installed executable changed. Probe it again.", 409);
    let source: string;
    let sourceHash: string;
    let name: string;
    let args: string[];
    if (input.authKind === "native-account" && !["codex", "acp:opencode"].includes(input.id))
      throw new RuntimeError("Native accounts are supported only for Codex and OpenCode.", 409);
    if (input.id === "codex") {
      if (!input.trustLocalCodex || !CODEX_VERSIONS.includes(probe.agent.version))
        throw new RuntimeError(
          `Use a supported Codex version (${CODEX_VERSIONS.join(", ")}) and confirm the local executable hash.`,
          409,
        );
      if (
        input.credentialName !== "OPENAI_API_KEY" ||
        input.inferenceHosts.some(
          (host) =>
            !(
              input.authKind === "native-account"
                ? ["api.openai.com", "chatgpt.com", "auth.openai.com"]
                : ["api.openai.com"]
            ).includes(host),
        )
      )
        throw new RuntimeError(
          "Codex supports separate OpenAI API-key authentication and api.openai.com egress only.",
          409,
        );
      source = "explicit-local-codex-trust";
      sourceHash = probe.executableHash;
      name = "Codex";
      args = [
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        "features.shell_tool=false",
        "-c",
        "features.enable_request_compression=false",
        "-c",
        "features.unified_exec=false",
        "-c",
        "features.apps=false",
        "-c",
        "features.plugins=false",
        "-c",
        "features.browser_use=false",
        "-c",
        "features.computer_use=false",
        "-c",
        "features.multi_agent=false",
        "-c",
        'web_search="disabled"',
        "-c",
        "mcp_servers={}",
        "-c",
        'model_provider="vektor"',
        "-c",
        'model_providers.vektor.name="OpenAI"',
        "-c",
        'model_providers.vektor.base_url="https://api.openai.com/v1"',
        "-c",
        'model_providers.vektor.env_key="OPENAI_API_KEY"',
        "-c",
        'model_providers.vektor.wire_api="responses"',
        "-c",
        "model_providers.vektor.requires_openai_auth=false",
        "-c",
        "model_providers.vektor.supports_websockets=false",
        "-c",
        "model_providers.vektor.request_max_retries=0",
        "-c",
        "model_providers.vektor.stream_max_retries=0",
      ];
      if (input.authKind === "native-account") {
        args = args.slice(0, args.indexOf('model_provider="vektor"') - 1);
        args.push("-c", 'cli_auth_credentials_store="file"');
      }
    } else {
      const registryId = input.id.slice(4);
      if (registryId === "codex-acp")
        throw new RuntimeError(
          "Select Codex's app-server entry; duplicate Codex interfaces are disabled.",
          409,
        );
      const entry = this.catalog.snapshot()?.agents.find((entry) => entry.id === registryId);
      if (!entry || entry.version !== probe.agent.version)
        throw new RuntimeError(
          "The probe version does not match the official registry snapshot.",
          409,
        );
      const binary = await officialBinary(entry);
      if (digest(binary) !== probe.executableHash)
        throw new RuntimeError(
          "The installed executable does not match the official registry artifact.",
          409,
        );
      source = entry.repository ?? entry.website ?? this.catalog.snapshot()!.source;
      sourceHash = digest(JSON.stringify(entry));
      name = entry.name;
      const target =
        entry.distribution.binary![process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64"]!;
      args = target.args ?? [];
      if (JSON.stringify(args) !== JSON.stringify(probe.args))
        throw new RuntimeError(
          "Probe with the registry's exact argument array before enabling this agent.",
          409,
        );
    }
    const directory = join(this.dataDir, "runners");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const command = await this.publishBinary(probe.command, probe.executableHash);
    const installation: Installation = {
      id: input.id,
      name,
      interface: probe.interface,
      version: probe.agent.version,
      command,
      args,
      executableHash: probe.executableHash,
      source,
      sourceHash,
      verifiedAt: new Date().toISOString(),
      enabled: false,
      inferenceHosts: input.inferenceHosts,
      credentialName: input.credentialName,
      ...(input.authKind ? { authKind: input.authKind } : {}),
    };
    if (
      previous &&
      (previous.authKind !== installation.authKind ||
        previous.credentialName !== installation.credentialName ||
        JSON.stringify(previous.inferenceHosts) !== JSON.stringify(installation.inferenceHosts))
    ) {
      this.credential(previous.id);
      deleteSetting(this.db, `runner.credentials.${previous.id}`);
      setSetting(
        this.db,
        `runner.authVersion.${previous.id}`,
        Number(getSetting(this.db, `runner.authVersion.${previous.id}`) ?? 0) + 1,
      );
    }
    this.save([...this.list().filter((entry) => entry.id !== input.id), installation]);
    this.resetHealth(input.id);
    if (previous) await this.removeUnusedBinary(previous.command);
    appendAudit(this.db, "runner.configured", null, {
      id: installation.id,
      executableHash: installation.executableHash,
      source,
      sourceHash,
      enabled: false,
    });
    return installation;
  }
  enable(id: string, enabled: boolean): Installation {
    const entry = this.get(id);
    if (!entry) throw new RuntimeError("Runner is not configured.", 404);
    if (enabled && !this.credential(id))
      throw new RuntimeError("Configure the separate agent credential before enabling it.", 409);
    const updated = { ...entry, enabled };
    this.save(this.list().map((item) => (item.id === id ? updated : item)));
    appendAudit(this.db, "runner.enablement_changed", null, { id, enabled });
    return updated;
  }
  async remove(id: string): Promise<void> {
    const entry = this.get(id);
    this.credential(id);
    this.save(this.list().filter((entry) => entry.id !== id));
    deleteSetting(this.db, `runner.credentials.${id}`);
    deleteSetting(this.db, `runner.health.${id}`);
    setSetting(
      this.db,
      `runner.authVersion.${id}`,
      Number(getSetting(this.db, `runner.authVersion.${id}`) ?? 0) + 1,
    );
    for (const profile of listProfiles(this.db, { includeArchived: true })) {
      const grants = this.grants(profile.id);
      if (grants.some((grant) => grant.runner === id))
        this.saveGrants(
          profile.id,
          grants.filter((grant) => grant.runner !== id),
        );
    }
    if (entry) {
      await this.removeUnusedBinary(entry.command);
      await this.removeUnusedBinary(this.companion(entry));
    }
    appendAudit(this.db, "runner.removed", null, { id });
  }

  grants(profileId: string): RunnerGrant[] {
    const stored = z
      .array(grantSchema)
      .safeParse(getSetting(this.db, `runner.grants.${profileId}`));
    if (stored.success) return stored.data;
    const legacy = grantSchema.safeParse(getSetting(this.db, `runner.grant.${profileId}`));
    return legacy.success && legacy.data.runner ? [legacy.data] : [];
  }
  grant(profileId: string, runner: string): RunnerGrant {
    return this.grants(profileId).find((grant) => grant.runner === runner) ?? grantSchema.parse({});
  }
  private saveGrants(profileId: string, grants: RunnerGrant[]): void {
    setSetting(this.db, `runner.grants.${profileId}`, grants);
    deleteSetting(this.db, `runner.grant.${profileId}`);
  }
  setGrant(profileId: string, grant: RunnerGrant): void {
    this.saveGrants(profileId, [
      ...this.grants(profileId).filter((existing) => existing.runner !== grant.runner),
      grant,
    ]);
    appendAudit(this.db, "runner.grant_changed", null, { profileId, grant });
  }
  credential(id: string): string | undefined {
    const stored = getSetting(this.db, `runner.credentials.${id}`);
    if (typeof stored !== "string") return undefined;
    try {
      const value = decryptSecret(stored, this.secretsKey);
      this.priorSecrets.add(value);
      return value;
    } catch {
      return undefined;
    }
  }
  setCredential(id: string, key: string | null): void {
    this.credential(id);
    this.resetHealth(id);
    if (!this.get(id)) throw new RuntimeError("Runner is not configured.", 404);
    if (key === null) deleteSetting(this.db, `runner.credentials.${id}`);
    else setSetting(this.db, `runner.credentials.${id}`, encryptSecret(key, this.secretsKey));
    setSetting(
      this.db,
      `runner.authVersion.${id}`,
      Number(getSetting(this.db, `runner.authVersion.${id}`) ?? 0) + 1,
    );
    appendAudit(this.db, "runner.credential_changed", null, { id, configured: key !== null });
  }
  refreshNativeCredential(id: string, previous: string, next: string): void {
    if (this.get(id)?.authKind !== "native-account" || this.credential(id) !== previous) return;
    this.priorSecrets.add(next);
    setSetting(this.db, `runner.credentials.${id}`, encryptSecret(next, this.secretsKey));
  }
  secrets(): string[] {
    const values = [
      ...this.list().map((entry) => this.credential(entry.id) ?? ""),
      ...this.priorSecrets,
    ];
    return [...values, ...values.flatMap(accountSecrets)];
  }
  async verifyExecutable(entry: Installation): Promise<void> {
    const companion = this.companion(entry);
    if (
      (await executableHash(entry.command)) !== entry.executableHash ||
      (companion && (await executableHash(companion)) !== entry.companionHash)
    )
      throw new RuntimeError(
        "The managed runner binary changed. Re-verify it before execution.",
        409,
      );
  }
}
