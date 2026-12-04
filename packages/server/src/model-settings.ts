import fs from "node:fs";
import type { StateDir } from "@open-instinct/core";

const FILE = "secrets/model.json";

export interface SavedModelSettings {
  model: string;
  providerId?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyDisabled?: boolean;
}

export function readModelSettings(state: StateDir): SavedModelSettings | undefined {
  const saved = state.readJson<Partial<SavedModelSettings> | undefined>(FILE, undefined);
  if (!saved || typeof saved.model !== "string") return undefined;
  return {
    model: saved.model,
    ...(typeof saved.providerId === "string" ? { providerId: saved.providerId } : {}),
    ...(typeof saved.displayName === "string" ? { displayName: saved.displayName } : {}),
    ...(typeof saved.baseUrl === "string" ? { baseUrl: saved.baseUrl } : {}),
    ...(typeof saved.apiKey === "string" ? { apiKey: saved.apiKey } : {}),
    ...(typeof saved.apiKeyDisabled === "boolean" ? { apiKeyDisabled: saved.apiKeyDisabled } : {}),
  };
}

export function saveModelSettings(state: StateDir, settings: SavedModelSettings): void {
  const file = state.path(FILE);
  fs.mkdirSync(state.path("secrets"), { recursive: true, mode: 0o700 });
  state.writeJson(FILE, settings);
  fs.chmodSync(file, 0o600);
}

export function applyModelSettings(settings: SavedModelSettings, env: NodeJS.ProcessEnv): void {
  env.INSTINCT_MODEL_PROVIDER = settings.model.slice(0, settings.model.indexOf("/"));
  if (settings.apiKeyDisabled) {
    delete env.INSTINCT_MODEL_API_KEY;
    env.INSTINCT_MODEL_API_KEY_DISABLED = "1";
  } else {
    delete env.INSTINCT_MODEL_API_KEY_DISABLED;
    if (settings.apiKey) env.INSTINCT_MODEL_API_KEY = settings.apiKey;
  }
  if (settings.baseUrl) env.OPENAI_BASE_URL = settings.baseUrl;
}
