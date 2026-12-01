import { init, Tiktoken } from '@dqbd/tiktoken/lite/init';
import encoding from '@dqbd/tiktoken/encoders/cl100k_base.json';
import wasmBase64 from 'grep-bardwiki:wasm';

let initialized;
export async function createTokenizer() {
    initialized ??= init(imports => {
        const bytes = Uint8Array.from(atob(wasmBase64), character => character.charCodeAt(0));
        return WebAssembly.instantiate(bytes, imports);
    });
    await initialized;
    const encoder = new Tiktoken(encoding.bpe_ranks, encoding.special_tokens, encoding.pat_str);
    let disposed = false;
    return {
        count(text) {
            if (disposed) throw new Error('grep-bardwiki tokenizer has been disposed');
            // Wiki text may literally contain special-token-looking strings; treat them as text.
            return encoder.encode(text, [], []).length;
        },
        dispose() { if (!disposed) { disposed = true; encoder.free(); } },
    };
}
