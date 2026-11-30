import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// Exercise the plugin's real functions without starting its UI or making API calls.
const source = readFileSync('plugin/RisuTrans_v3_risubard.js', 'utf8')
const tree = ts.createSourceFile('RisuTrans.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const names = [
    'buildInputPayload', '_extractImprovedTranslation', '_extractHeadedSection', '_stripStrayFence',
    'processPromptSlots', '_fixPromptTagTypos', '_applyInputContext',
]
const functions = []
function collect(node) {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) functions.push(node.getText(tree))
    ts.forEachChild(node, collect)
}
collect(tree)
const code = ts.transpileModule(functions.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

function plugin({ notes = '', language = 'English', context = '', turns = 2 } = {}) {
    const dependencies = {
        getTranslatorNotes: () => notes,
        getInputTlTargetLanguage: () => language,
        inputTlContextTurns: turns,
        _getRecentChatMessages: async () => [{ role: 'user', data: context }],
        _buildInputTlContext: () => context,
    }
    return new Function(...Object.keys(dependencies), `${code}\nreturn { buildInputPayload, processPromptSlots, _applyInputContext };`)(...Object.values(dependencies))
}

function improve(text) {
    return plugin().buildInputPayload('improve', 'original draft must not be sent', text)
}

describe('RisuTrans input payloads', () => {
    it('keeps translated Markdown and nested fences, stopping only after the outer block', () => {
        const translation = [
            '# A translated heading',
            '**A bold paragraph**',
            '```js',
            '## This is still translated content',
            '**So is this**',
            'console.log("hello")',
            '```',
            'The final paragraph.',
        ].join('\n')
        expect(improve(`## Improved\nOriginal improvement\n## Translation\n\`\`\`\`markdown\n${translation}\n\`\`\`\`\n## Notes\nDo not send these notes.`)).toBe(translation)
    })

    it.each([
        ['``````markdown', '```````', '`````\n# Keep this heading\n`````'],
        ['~~~~markdown', '~~~~~', '```js\nconst value = 1\n```\n~~~\n**Keep this bold line**\n~~~'],
    ])('honors fence type and opening length (%s)', (opening, closing, translation) => {
        expect(improve(`## Translation\n${opening}\n${translation}\n${closing}\n**Notes**\nExcluded`)).toBe(translation)
    })

    it('preserves body whitespace and CRLF when removing only the wrapper', () => {
        const translation = '  First line  \r\n\r\nLast line  '
        expect(improve(`## Translation\r\n\`\`\`\`text\r\n${translation}\r\n\`\`\`\`\r\n## Notes\r\nExcluded`)).toBe(translation)
    })

    it.each(['## Translation', '**Translation:**', 'Translation:', '### Translated text', '## 번역'])('accepts the existing heading variant %s', (heading) => {
        expect(improve(`${heading}\n\`\`\`\`\nTranslated text\n\`\`\`\``)).toBe('Translated text')
    })

    it('does not mistake a heading inside another fenced section for Translation', () => {
        expect(improve('## Improved\n````\n## Translation\nNot the translation\n````\n## Translation\nActual translation\n## Notes\nExcluded')).toBe('Actual translation')
    })

    it('keeps real fenced code embedded after an unfenced paragraph', () => {
        const translation = 'Translated paragraph\n```js\n# not a boundary\n```'
        expect(improve(`## Translation\n${translation}\n## Notes\nExcluded`)).toBe(translation)
    })

    it.each([
        null,
        '',
        '## Improved\nNo translation section',
        '## Translation\n\n## Notes\nNo translation',
        '## Translation\n````\n````',
        '## Translation\n~~~~\n  \n~~~~',
        '## Translation\n````text\nUnclosed\n## Notes\nStill unclosed',
        '## Translation\n`````\nToo short a closing fence\n````',
        '## Translation\n~~~~\nWrong closing fence\n````',
        '## Translation\nText\n```js\nUnclosed real code block',
    ])('refuses missing, empty or incomplete improvement output (%j)', (result) => {
        expect(() => improve(result)).toThrow(/Translation\(번역\) 섹션/)
    })

    it.each([undefined, null, '', ' \n\t '])('refuses empty plain output (%j)', (result) => {
        expect(() => plugin().buildInputPayload('plain', 'original draft', result)).toThrow('번역 결과가 비어 있습니다')
    })

    it('sends nonempty plain output without modifying it', () => {
        const translation = '  A translated line\n```text\nCode\n```\n'
        expect(plugin().buildInputPayload('plain', 'original', translation)).toBe(translation)
    })
})

describe('RisuTrans literal prompt slots', () => {
    const dollars = "$& $` $' $$"

    it('inserts content, notes and target language literally in one substitution pass', () => {
        const content = `User ${dollars} {{slot::tnote}} {{slot::lang}}`
        const notes = `Notes ${dollars} {{slot::content}} {{slot::lang}}`
        const language = `Language ${dollars} {{slot::content}}`
        const prompt = 'N={{slot::tnote}}\nL={{slot::lang}}\nC={{slot::content}}\nAgain={{slot::content}}'
        expect(plugin({ notes, language }).processPromptSlots(prompt, content)).toEqual({
            systemPrompt: `N=\n\nTranslator's Notes:\n${notes}\nL=${language}\nC=${content}\nAgain=${content}`,
            userText: content,
            contentEmbedded: true,
        })
    })

    it('does not treat a content slot appearing only in notes as a template slot', () => {
        const notes = `Notes ${dollars} {{slot::content}}`
        expect(plugin({ notes }).processPromptSlots('{{slot::tnote}}', 'Separate user')).toEqual({
            systemPrompt: `\n\nTranslator's Notes:\n${notes}`,
            userText: 'Separate user',
            contentEmbedded: false,
        })
    })

    it('retains typo normalization and unknown slots', () => {
        expect(plugin().processPromptSlots('{{solt::content}} {{slot::unknown}}', dollars)).toEqual({
            systemPrompt: `${dollars} {{slot::unknown}}`, userText: dollars, contentEmbedded: true,
        })
    })

    it('still appends untemplated ChatML notes literally', () => {
        const notes = `Notes ${dollars} {{slot::content}}`
        const prompt = '<|im_start|>system\nTranslate<|im_end|>'
        expect(plugin({ notes }).processPromptSlots(prompt, dollars)).toEqual({
            systemPrompt: `${prompt}\n\nTranslator's Notes:\n${notes}`, userText: dollars, contentEmbedded: false,
        })
    })

    it.each(['<history> \n</history>', '{{slot::context}}'])('inserts literal context through %s', async (placeholder) => {
        const context = `History ${dollars} {{slot::context}}`
        const content = `Input ${dollars}`
        const applied = await plugin({ context })._applyInputContext(`Before ${placeholder} After`, content)
        const replacement = placeholder.startsWith('<history>') ? `<history>\n${context}\n</history>` : context
        expect(applied).toEqual({ prompt: `Before ${replacement} After`, content })
    })

    it('keeps fallback context and separate user input literal', async () => {
        const context = `History ${dollars}`
        const content = `Input ${dollars}`
        expect(await plugin({ context })._applyInputContext('Translate', content)).toEqual({
            prompt: 'Translate',
            content: `# Previous conversation (context only)\n${context}\n\n# Text to translate\n${content}`,
        })
    })

    it('removes disabled context placeholders without changing content', async () => {
        expect(await plugin({ turns: 0 })._applyInputContext('Before {{slot::context}} After', dollars)).toEqual({
            prompt: 'Before  After', content: dollars,
        })
    })
})
