import type { ModManifest } from "@/lib/kokoro-bridge";

type ModMetadata = Pick<ModManifest, "name" | "description" | "locales">;

/** Match a regional language first, then its base language, then the author's defaults. */
export function modCopy(mod: ModMetadata, language?: string): { name: string; description: string; greeting?: string } {
  const translations = Object.entries(mod.locales ?? {});
  const tag = language?.toLowerCase().replace(/_/g, "-");
  for (const key of [tag, tag?.split("-")[0]]) {
    const match = translations.find(([locale]) => locale.toLowerCase() === key);
    if (match) return match[1];
  }
  return { name: mod.name, description: mod.description };
}
