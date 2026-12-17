import { useEffect, useState, type ComponentProps } from "react";

type SettingsPanel = typeof import("./SettingsPanel").default;

/** Defer the settings tree until the first open, then preserve drafts across closes. */
export default function SettingsPanelLoader(props: ComponentProps<SettingsPanel>) {
  const [Panel, setPanel] = useState<SettingsPanel>();
  const { isOpen, onClose } = props;
  useEffect(() => {
    if (!isOpen || Panel) return;
    let active = true;
    void import("./SettingsPanel").then(({ default: component }) => {
      if (active) setPanel(() => component);
    }).catch(error => {
      console.error("[Settings] Failed to load settings panel:", error);
      if (active) onClose();
    });
    return () => { active = false; };
  }, [isOpen, onClose, Panel]);

  return Panel ? <Panel {...props} /> : null;
}
