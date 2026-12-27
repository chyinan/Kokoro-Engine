---
title: Character Appearance, Actions, and Lip Sync
description: Switch between Live2D and VRM, adjust composition, rendering quality, and action mapping.
---

In **Settings → Character Appearance**, check the character being edited in the top right corner. After selecting a model, view the preview on the left, adjust the composition to your liking, and then save the draft.

[![Character Appearance Settings, Left Preview, Right Selection of Tsumugi or Hiyori](/Kokoro-Engine/media/Settings.png)](/Kokoro-Engine/media/Settings.png)

## Switch from Live2D to VRM

Kokoro defaults to using **Hiyori**, and Tsumugi uses the same-named **VRM** model. Clicking on different model cards allows you to compare effects. The main interface and desktop pet share the current character selection.

Use the three buttons below the preview area to switch between full-body, above-the-knees, or upper-body compositions. Enable eye tracking if you want the character to look at the mouse. Before switching models, you can try out the composition first to avoid mistaking position offset for the model disappearing.

## Import Your Own Model

- **VRM**：Enter the model library, select “Import VRM”, use the embedded VRM 0.x or 1.0 files within the resources, with a single file limit of 256 MiB. Re-importing the same file will reuse the existing model.
- **Live2D Community Edition**：Keep the relative positions of the `.model3.json`, `.moc3`, texture, and animation files within the model directory. Select the corresponding model through the model library. If loading fails, switch back to Hiyori first and confirm that rendering is normal.
- **Steam Edition**：The built-in Live2D entry is used for managing Cue. When importing an appearance, you can use the VRM model library.

## Play a specified action when the character is smiling

Cue is the name of an action command. After selecting Live2D, open **Cue Management**, find “Smile”, preview first, then edit the action group and expression. If the current model provides `Flick`, you can select it for a test playback. Models without separate expression files may also express emotions through actions.

Confirm after saving using the preview. Cues you only want to use manually can be placed in the prompt exclusion list. Whether the model can trigger it based on conversational emotions also depends on the output of the chat model.

## Adjusting Quality and Lip Sync

VRM can first use standard quality on a regular computer. Try the power-saving mode during gaming or video conferencing, with a frame rate limit of 24 FPS. High-quality mode will increase the GPU load.

When the mouth shape of Chinese speech reading lags behind the sound, you can install the optional component in **Speech Synthesis → Chinese Lip Sync Alignment**. [Learn about audio requirements and offline installation](https://github.com/chyinan/Kokoro-Engine/blob/main/docs/vrm.md).
