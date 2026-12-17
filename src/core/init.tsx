import { registry } from "../ui/registry/ComponentRegistry";
import ChatPanel from "../ui/widgets/ChatPanel";
import HeaderBar from "../ui/widgets/HeaderBar";
import { AvatarStage, Live2DStage } from "../features/avatar/AvatarStage";
import { ModList } from "../ui/mods/ModList";
import SettingsPanelLoader from "../ui/widgets/SettingsPanelLoader";

export function registerCoreComponents() {
    registry.register("ChatPanel", ChatPanel);
    registry.register("SettingsPanel", SettingsPanelLoader);
    registry.register("AvatarStage", AvatarStage);
    registry.register("Live2DStage", Live2DStage);
    registry.register("HeaderBar", HeaderBar);
    registry.register("ModList", ModList);
}
