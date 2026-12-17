import worklet from "@met4citizen/headaudio/dist/headworklet.min.mjs?url";
import model from "@met4citizen/headaudio/dist/model-en-mixed.bin?url";
import { HeadAudio } from "@met4citizen/headaudio/dist/headaudio.min.mjs";
import { visemes, type Viseme } from "./speech-visemes";

export async function createVisemeDetector(context: AudioContext, source: AudioNode) {
    await context.audioWorklet.addModule(worklet);
    const node = new HeadAudio(context, { processorOptions: { visemeEventsEnabled: true } });
    await node.loadModel(model);
    let active = false;
    let current: Viseme | undefined;
    let expires = 0;
    node.onviseme = ({ viseme }) => {
        current = visemes[viseme];
        expires = context.currentTime + 0.12;
    };
    node.onended = () => { current = undefined; };
    node.onprocessorerror = () => { current = undefined; };
    return {
        enable(enabled: boolean) {
            if (enabled === active) return;
            current = undefined;
            if (enabled) {
                node.start();
                source.connect(node);
            } else {
                source.disconnect(node);
                node.stop();
            }
            active = enabled;
        },
        read: () => active && context.currentTime < expires ? current : undefined,
    };
}
