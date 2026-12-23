import type { CharacterRecord } from "@/lib/kokoro-bridge";
import { version as kokoroVersion } from "../../../characters/kokoro/character.json";
import { version as tsumugiVersion } from "../../../characters/tsumugi/character.json";

export function bundledTemplateVersion(id: string | null | undefined) {
  if (id === "kokoro") return kokoroVersion;
  if (id === "tsumugi") return tsumugiVersion;
  return undefined;
}

/** Defaults for instances assembled locally before a SQLite record exists. */
export const emptyCharacterDetails = {
  template_id: null,
  template_version: null,
  template_snapshot_json: null,
  description: "",
  avatar_path: null,
  greeting: "",
  greeting_consumed_at: null,
  greeting_message_id: null,
  example_dialogue: "",
  runtime_profile_json: "{}",
  user_modified_at: null,
} satisfies Partial<CharacterRecord>;

/** Factory instances use the template ID, with a UUID suffix only on ID collision.
 * Duplicates carry template metadata too, but have their own independent IDs.
 */
export function isOriginalBundledProfile(record: Pick<CharacterRecord,
  "id" | "source_format" | "template_id" | "template_version" | "template_snapshot_json"
>) {
  const template = record.template_id;
  if (record.source_format !== "template" || record.template_version !== "1.0.0"
      || (template !== "kokoro" && template !== "tsumugi") || !record.template_snapshot_json) return false;
  if (record.id !== template && !new RegExp("^" + template + "-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$").test(record.id)) return false;
  try {
    const snapshot = JSON.parse(record.template_snapshot_json);
    return snapshot.id === template && snapshot.version === record.template_version && snapshot.author === "Kokoro Engine";
  } catch {
    return false;
  }
}

/** A past provisioning marker applies to automatic startup only.
 * An explicit install can recreate a missing instance without duplicating a live one.
 */
export function needsCharacterInstance(
  templateId: string,
  characters: readonly Pick<CharacterRecord, "template_id">[],
  provisioned: ReadonlySet<string>,
  requestedId?: string,
) {
  return (requestedId === templateId || !provisioned.has(templateId))
    && !characters.some(character => character.template_id === templateId);
}
