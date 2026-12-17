declare module "@met4citizen/headaudio/dist/headaudio.min.mjs" {
    export class HeadAudio extends AudioWorkletNode {
        constructor(ctx: AudioContext, options: AudioWorkletNodeOptions);
        loadModel(url: string): Promise<void>;
        onviseme: (data: { viseme: number }) => void;
        onended: () => void;
        start(): void;
        stop(): void;
    }
}
