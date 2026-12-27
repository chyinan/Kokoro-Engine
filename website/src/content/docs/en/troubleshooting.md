---
title: Common Issues and Troubleshooting
description: Troubleshoot issues such as no response in chat, model disappearance, silent voice, installation interruption, and import failure.
---

First check the version number in **Settings → About Engine**. When troubleshooting, change only one setting at a time and retest with the same sentence “Hello” to determine which step took effect.

## No response in chat

First determine whether you are still in “Offline Demo”. The demo only responds to preset options. Free input requires first connecting to [Cloud Service](../cloud/) or [Local Model](../local/).

| The phenomenon you observed | Next step |
| --- | --- |
| 401 or Unauthorized | Check if the current service provider's key is empty, whether the paste is complete, and confirm that it has been saved to the configuration currently in use. |
| 403 or Unauthorized Access | Confirm that the account can use the model, and the key and interface are in the same region. |
| 404 or Model Not Found | Compare with the preset to check the address, then use “Discover Model” to select the complete ID. |
| 429 or Too Many Requests | Pause automatic requests, check the service provider's quota and frequency limits, and retry later. |
| Connection Refused | For local services, first confirm the running status and port. For cloud services, check the network. |
| Long waiting or timeout | First, test with a short question to wait for the local model to load. If multiple services fail at the same time, check the network. |

When the model can list but cannot chat, switch to another chat model and confirm that the vector retrieval model is not selected. Use the retry on the corresponding message after a request fails to avoid sending duplicates.

## The character disappears, but the background and chat remain

First open the 'Character Appearance' to preview. Switch back to the built-in Hiyori or Tsumugi to try. Only when the custom model is abnormal, check if the file is complete and the path has changed. When re-importing VRM, please use the original file.

If the screen is blank after being backgrounded for a long time, first keep the input box draft, save the settings, and then try to reopen the window or restart the application. When reporting, note whether you have minimized, the computer has slept, or switched displays.

## No sound in voice

First click 'Voice Synthesis → Test Voice'. If the playback has no sound, check the system volume, output device, and current voice tone. If the playback works but new replies do not, check the automatic voice playback switch for the current character. For issues with voice from recording, see [Microphone Troubleshooting](../voice-input/).

## Memory model or module download failed

Confirm that there is enough disk space and the target directory is writable. If the market can be opened but the download fails, retry the individual package later. If the verification fails, please re-obtain it from a trusted source and keep the verification mechanism. You can continue chatting first before the memory model is installed.

## Character import failed or duplicate ID displayed

Normal images lack character card data; you can switch to PNG or JSON containing character information. If the market shows it is already installed, first check the character list. If using 0.5.0, encountering `UNIQUE constraint failed: characters.id`, please upgrade to 0.5.1 or a newer version and restart. Keep the original database.

## Still cannot be resolved

[Submit a usage issue](https://github.com/chyinan/Kokoro-Engine/issues/new?template=support.yml) or [report a reproducible failure](https://github.com/chyinan/Kokoro-Engine/issues/new?template=bug_report.yml). Attach the version, system, operation steps, expected results, and actual errors. Please [hide sensitive information](../privacy/) before uploading.
