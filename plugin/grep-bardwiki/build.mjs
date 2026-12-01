import { build } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Same standalone IIFE convention as translation-viewer; no runtime CDN or WASM fetch.
await build({
    configFile: false,
    publicDir: false,
    plugins: [{
        name: 'grep-bardwiki-inline-tokenizer',
        resolveId(id) { if (id === 'grep-bardwiki:wasm') return '\0grep-bardwiki:wasm'; },
        load(id) {
            if (id !== '\0grep-bardwiki:wasm') return;
            const data = readFileSync(fileURLToPath(import.meta.resolve('@dqbd/tiktoken/lite/tiktoken_bg.wasm')));
            return `export default ${JSON.stringify(data.toString('base64'))};`;
        },
    }],
    build: {
        target: 'es2022',
        outDir: fileURLToPath(new URL('../', import.meta.url)),
        emptyOutDir: false,
        minify: false,
        lib: {
            entry: fileURLToPath(new URL('./index.js', import.meta.url)),
            name: 'GrepBardWiki', formats: ['iife'], fileName: () => 'grep-bardwiki.js',
        },
        rollupOptions: { output: { banner: [
            '//@name grep-bardwiki',
            '//@display-name grep-bardwiki',
            '//@version 1.1.0',
            '//@api 3.0',
            '//@allowed-ipc provider-manager',
            '// Read-only BardWiki lookup for Yumi Provider Manager. Settings: grep-bardwiki.',
            '// Bundles the MIT-licensed @dqbd/tiktoken cl100k_base tokenizer.',
            '// Built from plugin/grep-bardwiki/ with node plugin/grep-bardwiki/build.mjs.',
            '/*!',
            'Bundled @dqbd/tiktoken — MIT License',
            'Copyright (c) 2022 OpenAI, Shantanu Jain',
            '',
            'Permission is hereby granted, free of charge, to any person obtaining a copy',
            'of this software and associated documentation files (the "Software"), to deal',
            'in the Software without restriction, including without limitation the rights',
            'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
            'copies of the Software, and to permit persons to whom the Software is',
            'furnished to do so, subject to the following conditions:',
            '',
            'The above copyright notice and this permission notice shall be included in all',
            'copies or substantial portions of the Software.',
            '',
            'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
            'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
            'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
            'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
            'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
            'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
            'SOFTWARE.',
            '*/',
        ].join('\n') } },
    },
});
