import { getTokenizer } from "kuromojin";
import dictionaryUrl from "kuromojin/dict/kuromojin.dict?url";
import { extractKeywords } from "./graph-keywords";

const tokenizer = getTokenizer({ dicPath: dictionaryUrl }).catch(() => undefined);
self.onmessage = async ({ data }: MessageEvent<{ request: string; texts: string[] }>) => {
    const analyzer = await tokenizer;
    const words = data.texts.map(text => extractKeywords(text, analyzer));
    self.postMessage({ request: data.request, words });
};
