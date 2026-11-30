import { deleteSetting, getSetting, setSetting, type VektorDatabase } from "@vektor/db";
import { phoneSettingsInputSchema, type PhoneSettingsInput } from "@vektor/shared";
import type { z } from "zod";
import { RuntimeError } from "../runtime/terminal.js";
import { decryptSecret, encryptSecret } from "../secrets.js";

const keyName = "voice.twilio";
const storedSchema = phoneSettingsInputSchema.required();

export class PhoneSettings {
  private readonly priorTokens = new Set<string>();
  constructor(
    private readonly db: VektorDatabase,
    private readonly secretsKey: Buffer,
  ) {}

  read() {
    const stored = getSetting(this.db, keyName);
    if (typeof stored !== "string") return null;
    try {
      const settings = storedSchema.parse(JSON.parse(decryptSecret(stored, this.secretsKey)));
      this.priorTokens.add(settings.authToken);
      return settings;
    } catch {
      return null;
    }
  }

  publicSettings() {
    const current = this.read();
    if (!current) return null;
    const { authToken: _authToken, ...settings } = current;
    return settings;
  }

  update(input: PhoneSettingsInput | null) {
    const previous = this.read();
    if (input === null) {
      deleteSetting(this.db, keyName);
      return;
    }
    const authToken =
      input.authToken ??
      (previous?.accountSid === input.accountSid ? previous.authToken : undefined);
    if (!authToken) throw new RuntimeError("Enter the Twilio Auth Token.", 400);
    const settings = storedSchema.parse({ ...input, authToken });
    setSetting(this.db, keyName, encryptSecret(JSON.stringify(settings), this.secretsKey));
    this.priorTokens.add(authToken);
  }

  secrets() {
    this.read();
    return [...this.priorTokens];
  }
}

export type TwilioSettings = z.infer<typeof storedSchema>;
