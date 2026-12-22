import { use, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useAuth } from '../state/use-auth'
import { ChunkBoundary } from '../components/chunk-boundary'
import { loadRussianCatalog, translateText } from './catalog'
import { UiContext, useUiPreferences } from './locale-context'
import type { UiLanguage, UiPreferences } from './locale-context'

const browserLanguageKey = 'mmsmanager-language'
const defaults: UiPreferences = { language: 'en', theme: 'dark', accent: 'moss', density: 'comfortable', reducedMotion: false }
const renderedText = new WeakMap<Text, { source: string; output: string }>()
const renderedAttributes = new WeakMap<Element, Map<string, { source: string; output: string }>>()
const translatableAttributes = ['aria-label', 'title', 'placeholder', 'alt'] as const
const protectedContent = 'script,style,textarea,code,pre,[data-no-translate],.console-line,.console-output,.log-line,.log-output,.log-message,.player-name,.local-player-names,.file-name,.local-file-name,.local-world-name,.property-key,.property-value'
const protectedAttributes = 'script,style,code,pre,[data-no-translate],.console-line,.console-output,.log-line,.log-output,.log-message,.player-name,.local-player-names,.file-name,.local-file-name,.local-world-name,.property-key,.property-value'

function getBrowserLanguage(): UiLanguage {
  try { return window.localStorage.getItem(browserLanguageKey) === 'ru' ? 'ru' : 'en' }
  catch { return 'en' }
}

function shouldSkip(element: Element | null): boolean {
  return Boolean(element?.closest(protectedContent))
}

function shouldSkipAttributes(element: Element | null): boolean {
  return Boolean(element?.closest(protectedAttributes))
}

function translateTextNode(node: Text, language: UiLanguage) {
  const current = node.nodeValue ?? ''
  const previous = renderedText.get(node)
  const source = previous && current === previous.output ? previous.source : current
  const output = translateText(source, language)
  renderedText.set(node, { source, output })
  if (current !== output) node.nodeValue = output
}

function translateAttributes(element: Element, language: UiLanguage) {
  if (shouldSkipAttributes(element)) return
  let stored = renderedAttributes.get(element)
  if (!stored) { stored = new Map(); renderedAttributes.set(element, stored) }
  for (const name of translatableAttributes) {
    const current = element.getAttribute(name)
    if (current === null) continue
    const previous = stored.get(name)
    const source = previous && current === previous.output ? previous.source : current
    const output = translateText(source, language)
    stored.set(name, { source, output })
    if (current !== output) element.setAttribute(name, output)
  }
}

function translateSubtree(root: Node, language: UiLanguage) {
  if (root instanceof Text) {
    if (!shouldSkip(root.parentElement)) translateTextNode(root, language)
    return
  }
  if (!(root instanceof Element) && !(root instanceof Document)) return
  if (root instanceof Element) {
    translateAttributes(root, language)
    if (shouldSkip(root)) return
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (node instanceof Element && shouldSkip(node)) return NodeFilter.FILTER_REJECT
      if (node instanceof Text) return shouldSkip(node.parentElement) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
      return NodeFilter.FILTER_ACCEPT
    },
  })
  let node = walker.nextNode()
  while (node) {
    if (node instanceof Text) translateTextNode(node, language)
    else if (node instanceof Element) translateAttributes(node, language)
    node = walker.nextNode()
  }
}

function useDocumentLanguage(language: UiLanguage) {
  useLayoutEffect(() => {
    const root = document.getElementById('root')
    if (!root) return
    // A lazy route or a request can commit between animation frames. Translate
    // its mutations in the DOM observer microtask, before painting or exposing
    // the new UI, without walking the entire workspace on every live update.
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (!root.contains(mutation.target)) continue
        if (mutation.type === 'childList') {
          for (const node of mutation.addedNodes) if (root.contains(node)) translateSubtree(node, language)
        } else if (mutation.type === 'characterData' && mutation.target instanceof Text) {
          translateSubtree(mutation.target, language)
        } else if (mutation.target instanceof Element) {
          translateAttributes(mutation.target, language)
        }
      }
      // Ignore the records produced by our own synchronous translations.
      observer.takeRecords()
    })
    translateSubtree(root, language)
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...translatableAttributes] })
    return () => observer.disconnect()
  }, [language])
}

export function LocaleProvider({ children }: { children: ReactNode }) {
  const auth = useAuth()
  const user = auth.snapshot?.user
  const [browserLanguage, setBrowserLanguage] = useState<UiLanguage>(getBrowserLanguage)
  const [preview, setPreviewState] = useState<Partial<UiPreferences>>({})
  const saved = user?.preferences
  const preferences = useMemo<UiPreferences>(() => ({
    language: saved?.language ?? browserLanguage,
    theme: saved?.theme ?? defaults.theme,
    accent: saved?.accent ?? defaults.accent,
    density: saved?.density ?? defaults.density,
    reducedMotion: saved?.reducedMotion ?? defaults.reducedMotion,
    ...preview,
  }), [saved?.language, saved?.theme, saved?.accent, saved?.density, saved?.reducedMotion, browserLanguage, preview])

  useEffect(() => { setPreviewState({}) }, [user?.id])

  const setPreview = useCallback((next: Partial<UiPreferences>) => setPreviewState((current) => ({ ...current, ...next })), [])
  const clearPreview = useCallback(() => setPreviewState({}), [])
  const setLanguage = useCallback((language: UiLanguage) => {
    if (user) setPreviewState((current) => ({ ...current, language }))
    else {
      setBrowserLanguage(language)
      try { window.localStorage.setItem(browserLanguageKey, language) } catch { /* A private browsing policy may disable storage. */ }
    }
  }, [user])

  const context = useMemo(() => ({ preferences, language: preferences.language, setLanguage, setPreview, clearPreview }), [preferences, setLanguage, setPreview, clearPreview])
  return <ChunkBoundary language={preferences.language}><LocaleReady context={context}>{children}</LocaleReady></ChunkBoundary>
}

// Keep one component identity across switches; Suspense hides, rather than
// unmounts, an already-open form while the Russian dictionary arrives.
function LocaleReady({ context, children }: { context: ReturnType<typeof useUiPreferences>; children: ReactNode }) {
  const language = context.language
  if (language === 'ru') use(loadRussianCatalog())
  const [committed, setCommitted] = useState<typeof context | null>(null)
  useLayoutEffect(() => {
    document.documentElement.lang = language
    setCommitted(context)
  }, [context, language])
  useDocumentLanguage(committed?.language ?? language)
  return committed && <UiContext.Provider value={committed}>{children}</UiContext.Provider>
}

export function LanguagePicker() {
  const { language, setLanguage } = useUiPreferences()
  const ru = language === 'ru'
  return <label className="language-picker"><span>{ru ? 'Язык' : 'Language'}</span><select aria-label={ru ? 'Язык' : 'Language'} value={language} onChange={(event) => setLanguage(event.target.value as UiLanguage)}><option value="en">English</option><option value="ru">Русский</option></select></label>
}
