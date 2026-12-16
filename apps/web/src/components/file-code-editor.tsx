import { useEffect, useRef } from 'react'
import { EditorState, Compartment, type Extension } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from '@codemirror/search'
import { tags } from '@lezer/highlight'
import { Search } from 'lucide-react'
import { currentLocale, translateText } from '../i18n/catalog'

const highlighting = HighlightStyle.define([
  { tag: [tags.comment, tags.meta], color: 'var(--text-muted)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--accent)' },
  { tag: [tags.number, tags.bool, tags.null], color: '#b39b74' },
  { tag: [tags.propertyName, tags.keyword, tags.definition(tags.variableName)], color: 'var(--text)' },
])

const russianPhrases = {
  Find: 'Найти', Replace: 'Заменить', next: 'далее', previous: 'назад', all: 'все',
  'match case': 'учитывать регистр', regexp: 'регулярное выражение', 'by word': 'слово целиком',
  replace: 'заменить', 'replace all': 'заменить всё', close: 'закрыть',
  'current match': 'текущее совпадение', 'on line': 'в строке',
}

const theme = EditorView.theme({
  '&': { color: 'var(--text)', backgroundColor: 'var(--surface-input)', fontSize: '13px' },
  '.cm-content': { fontFamily: "'DM Mono', monospace", caretColor: 'var(--text)', minHeight: '180px' },
  '.cm-scroller': { overflow: 'auto', maxHeight: 'min(48vh, 440px)', fontFamily: "'DM Mono', monospace", lineHeight: '1.55' },
  '.cm-gutters': { color: 'var(--text-muted)', backgroundColor: 'var(--surface)', borderRight: '1px solid var(--line)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--surface-hover, var(--surface))' },
  '&.cm-focused': { outline: '1px solid var(--accent)' },
  '.cm-panels, .cm-panel': { color: 'var(--text)', backgroundColor: 'var(--surface)' },
  '.cm-panel input, .cm-panel button': { color: 'var(--text)', backgroundColor: 'var(--surface-input)', border: '1px solid var(--line)' },
})

async function languageFor(path: string): Promise<Extension> {
  const name = path.split('/').at(-1)?.toLowerCase() ?? ''
  if (name.endsWith('.json')) return (await import('@codemirror/lang-json')).json()
  if (/\.ya?ml$/.test(name)) return (await import('@codemirror/lang-yaml')).yaml()
  if (name.endsWith('.toml')) return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/toml')).toml)
  if (name.endsWith('.properties')) return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/properties')).properties)
  return []
}

export default function FileCodeEditor({ path, value, readOnly, onChange }: { path: string; value: string; readOnly: boolean; onChange: (value: string) => void }) {
  const element = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const language = useRef(new Compartment())
  const mode = useRef(new Compartment())
  const change = useRef(onChange)
  const initial = useRef({ value, readOnly })
  useEffect(() => { change.current = onChange }, [onChange])

  useEffect(() => {
    if (!element.current) return
    const editor = new EditorView({
      parent: element.current,
      state: EditorState.create({
        doc: initial.current.value,
        extensions: [
          EditorState.phrases.of(currentLocale() === 'ru' ? russianPhrases : {}),
          lineNumbers(), highlightActiveLine(), drawSelection(), history(), bracketMatching(),
          syntaxHighlighting(highlighting), highlightSelectionMatches(), EditorView.lineWrapping, theme,
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          language.current.of([]),
          mode.current.of([EditorState.readOnly.of(initial.current.readOnly), EditorView.editable.of(!initial.current.readOnly)]),
          EditorView.contentAttributes.of({ 'aria-label': translateText('Text file contents', currentLocale()), role: 'textbox', 'aria-multiline': 'true', tabindex: '0' }),
          EditorView.updateListener.of((update) => { if (update.docChanged) change.current(update.state.doc.toString()) }),
        ],
      }),
    })
    view.current = editor
    return () => { view.current = null; editor.destroy() }
  }, [])

  useEffect(() => {
    let active = true
    void languageFor(path).then((extension) => {
      if (active && view.current) view.current.dispatch({ effects: language.current.reconfigure(extension) })
    }).catch(() => { /* plain text remains available if a language chunk fails */ })
    return () => { active = false }
  }, [path])
  useEffect(() => {
    view.current?.dispatch({ effects: mode.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]) })
  }, [readOnly])
  useEffect(() => {
    const editor = view.current
    if (editor && editor.state.doc.toString() !== value.replace(/\r\n|\r/g, '\n')) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } })
    }
  }, [value])

  return <div className="file-code-editor">
    <button className="file-code-search" type="button" onClick={() => { if (view.current) openSearchPanel(view.current) }}>
      <Search size={15} /> {translateText('Find in file', currentLocale())}
    </button>
    <div ref={element} className="file-code-surface" />
  </div>
}
