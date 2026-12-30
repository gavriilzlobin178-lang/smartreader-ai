import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen, Bookmark, BookmarkPlus, Check, ChevronLeft, ChevronRight, Download,
  Home, Languages, Library, List, Loader2, Plus, Settings as SettingsIcon,
  Trash2, Upload, Volume2, X,
} from 'lucide-react';
import { db, deleteBookCascade, type Book, type Bookmark as BookmarkT, type Chapter, type VocabWord } from './db';
import { parseBookFile } from './parse';
import { testGeminiKey, translateParagraph, translateWord, type Service, type WordResult } from './translate';

type Tab = 'read' | 'library' | 'vocab' | 'settings';
type Theme = 'dark' | 'light' | 'sepia';

interface Settings {
  theme: Theme;
  fontSize: number;
  lineHeight: number;
  service: Service;
  geminiKey: string;
  model: string;
}

const SETTINGS_KEY = 'smartreader-settings';
const defaultSettings: Settings = {
  theme: 'dark', fontSize: 19, lineHeight: 1.65, service: 'gemini', geminiKey: '', model: 'gemini-3.5-flash-lite',
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...defaultSettings, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch { /* ignore */ }
  return defaultSettings;
}

const themes: Record<Theme, { bg: string; surface: string; text: string; muted: string; border: string; accent: string }> = {
  dark: { bg: '#0b0b0f', surface: '#17171f', text: '#ece7db', muted: '#9a958a', border: '#26262f', accent: '#5eead4' },
  light: { bg: '#faf8f2', surface: '#ffffff', text: '#1c1a16', muted: '#6f6a5e', border: '#e4ded0', accent: '#0d9488' },
  sepia: { bg: '#f3e9d2', surface: '#efe3c8', text: '#433422', muted: '#8a7554', border: '#ddcdaa', accent: '#b45309' },
};

const uid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

function sentenceFor(paragraph: string, word: string): string {
  const sentences = paragraph.match(/[^.!?…]+[.!?…]+["»”']?|[^.!?…]+$/g) ?? [paragraph];
  const found = sentences.find((s) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(s));
  return (found ?? paragraph).trim();
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export default function App() {
  const [tab, setTab] = useState<Tab>('read');
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [books, setBooks] = useState<Book[]>([]);
  const [vocab, setVocab] = useState<VocabWord[]>([]);
  const [bookmarks, setBookmarks] = useState<BookmarkT[]>([]);
  const [currentBookId, setCurrentBookId] = useState<string | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [chapterIdx, setChapterIdx] = useState(0);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showToc, setShowToc] = useState(false);
  const [showBookmarks, setShowBookmarks] = useState(false);
  const [wordSheet, setWordSheet] = useState<{ word: string; sentence: string } | null>(null);
  const [wordResult, setWordResult] = useState<WordResult | null>(null);
  const [wordLoading, setWordLoading] = useState(false);
  const [wordError, setWordError] = useState('');
  const [paraTranslations, setParaTranslations] = useState<Record<number, string>>({});
  const [paraLoading, setParaLoading] = useState<number | null>(null);
  const [keyTest, setKeyTest] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<{ paraIdx?: number; ratio?: number } | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);

  const t = themes[settings.theme];
  const currentBook = books.find((b) => b.id === currentBookId) ?? null;
  const chapter = chapters[chapterIdx] ?? null;
  const savedSet = useMemo(() => new Set(vocab.flatMap((v) => [v.word.toLowerCase(), v.lemma.toLowerCase()])), [vocab]);
  const bookBookmarks = bookmarks.filter((b) => b.bookId === currentBookId).sort((a, b) => b.createdAt - a.createdAt);

  useEffect(() => {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  }, [settings]);

  const refresh = useCallback(async () => {
    const [bs, vs, bms] = await Promise.all([db.all<Book>('books'), db.all<VocabWord>('vocab'), db.all<BookmarkT>('bookmarks')]);
    bs.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
    vs.sort((a, b) => b.createdAt - a.createdAt);
    setBooks(bs); setVocab(vs); setBookmarks(bms);
    return bs;
  }, []);

  const openBook = useCallback(async (book: Book, target?: { chapterIdx: number; paraIdx?: number }) => {
    const all = await db.all<Chapter>('chapters');
    const chs = all.filter((c) => c.bookId === book.id).sort((a, b) => a.idx - b.idx);
    const idx = Math.min(target?.chapterIdx ?? book.chapterIdx ?? 0, Math.max(0, chs.length - 1));
    setChapters(chs);
    setCurrentBookId(book.id);
    setChapterIdx(idx);
    setParaTranslations({});
    pendingScroll.current = target?.paraIdx != null ? { paraIdx: target.paraIdx } : { ratio: book.scrollRatio ?? 0 };
    const updated = { ...book, lastOpenedAt: Date.now() };
    await db.put('books', updated);
    setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
    setTab('read');
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const bs = await refresh();
        if (bs.length > 0) await openBook(bs[0]);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Не удалось загрузить библиотеку.');
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Restore scroll after chapter render.
  useEffect(() => {
    const el = scrollRef.current;
    const pending = pendingScroll.current;
    if (!el || !pending || !chapter) return;
    const raf = requestAnimationFrame(() => {
      if (pending.paraIdx != null) {
        el.querySelector(`[data-para="${pending.paraIdx}"]`)?.scrollIntoView({ block: 'start' });
      } else if (pending.ratio) {
        el.scrollTop = pending.ratio * (el.scrollHeight - el.clientHeight);
      } else {
        el.scrollTop = 0;
      }
      pendingScroll.current = null;
    });
    return () => cancelAnimationFrame(raf);
  }, [chapter, tab]);

  const persistPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !currentBook) return;
    const max = el.scrollHeight - el.clientHeight;
    const ratio = max > 0 ? el.scrollTop / max : 0;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const updated = { ...currentBook, chapterIdx, scrollRatio: ratio, lastOpenedAt: Date.now() };
      void db.put('books', updated);
      setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    }, 400);
  }, [currentBook, chapterIdx]);

  async function handleImport(file: File) {
    setImporting(true); setError(''); setNotice('');
    try {
      const parsed = await parseBookFile(file);
      const book: Book = {
        id: uid(), title: parsed.title, author: parsed.author, addedAt: Date.now(),
        chapterCount: parsed.chapters.length, chapterIdx: 0, scrollRatio: 0, lastOpenedAt: Date.now(),
      };
      await db.put('books', book);
      for (let i = 0; i < parsed.chapters.length; i++) {
        await db.put('chapters', {
          id: `${book.id}:${i}`, bookId: book.id, idx: i,
          title: parsed.chapters[i].title, paragraphs: parsed.chapters[i].paragraphs,
        } satisfies Chapter);
      }
      await refresh();
      await openBook(book);
      setNotice(`Книга «${book.title}» добавлена: ${book.chapterCount} глав.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось импортировать книгу.');
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function removeBook(book: Book) {
    if (!window.confirm(`Удалить «${book.title}» и её закладки?`)) return;
    await deleteBookCascade(book.id);
    if (currentBookId === book.id) { setCurrentBookId(null); setChapters([]); }
    await refresh();
  }

  function goChapter(idx: number) {
    const next = Math.max(0, Math.min(idx, chapters.length - 1));
    setChapterIdx(next);
    setParaTranslations({});
    pendingScroll.current = { ratio: 0 };
    if (currentBook) {
      const updated = { ...currentBook, chapterIdx: next, scrollRatio: 0 };
      void db.put('books', updated);
      setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    }
  }

  async function addBookmark() {
    if (!currentBook || !chapter) return;
    const el = scrollRef.current;
    let paraIdx = 0;
    if (el) {
      const paras = Array.from(el.querySelectorAll<HTMLElement>('[data-para]'));
      const top = el.getBoundingClientRect().top;
      const visible = paras.find((p) => p.getBoundingClientRect().bottom > top + 60);
      paraIdx = visible ? Number(visible.dataset.para) : 0;
    }
    const bm: BookmarkT = {
      id: uid(), bookId: currentBook.id, chapterIdx, paraIdx,
      snippet: (chapter.paragraphs[paraIdx] ?? '').slice(0, 110), createdAt: Date.now(),
    };
    const others = bookmarks.filter((b) => b.bookId === currentBook.id);
    for (const o of others) await db.del('bookmarks', o.id);
    await db.put('bookmarks', bm);
    setBookmarks((prev) => [bm, ...prev.filter((x) => x.bookId !== currentBook.id)]);
    setNotice('Закладка поставлена.');
  }

  async function toggleBookmarkAt(paraIdx: number) {
    if (!currentBook || !chapter) return;
    const existing = bookmarks.find((b) => b.bookId === currentBook.id && b.chapterIdx === chapterIdx && b.paraIdx === paraIdx);
    if (existing) {
      await db.del('bookmarks', existing.id);
      setBookmarks((prev) => prev.filter((x) => x.id !== existing.id));
      setNotice('Закладка с этого абзаца снята.');
      return;
    }
    const bm: BookmarkT = {
      id: uid(), bookId: currentBook.id, chapterIdx, paraIdx,
      snippet: (chapter.paragraphs[paraIdx] ?? '').slice(0, 110), createdAt: Date.now(),
    };
    const others = bookmarks.filter((b) => b.bookId === currentBook.id);
    for (const o of others) await db.del('bookmarks', o.id);
    await db.put('bookmarks', bm);
    setBookmarks((prev) => [bm, ...prev.filter((x) => x.bookId !== currentBook.id)]);
    setNotice('Закладка переехала на этот абзац.');
  }

  async function tapWord(word: string, paragraph: string) {
    const sentence = sentenceFor(paragraph, word);
    setWordSheet({ word, sentence });
    setWordResult(null); setWordError(''); setWordLoading(true);
    try {
      const service: Service = settings.service === 'gemini' && !settings.geminiKey ? 'google' : settings.service;
      const result = await translateWord(service, settings.geminiKey.trim(), settings.model, word, sentence);
      setWordResult(result);
    } catch (e) {
      setWordError(e instanceof Error ? e.message : 'Перевод не удался.');
    } finally {
      setWordLoading(false);
    }
  }

  async function translatePara(idx: number, paragraph: string) {
    if (paraTranslations[idx]) {
      setParaTranslations((prev) => { const n = { ...prev }; delete n[idx]; return n; });
      return;
    }
    setParaLoading(idx); setError('');
    try {
      const service: Service = settings.service === 'gemini' && !settings.geminiKey ? 'google' : settings.service;
      const out = await translateParagraph(service, settings.geminiKey.trim(), settings.model, paragraph);
      setParaTranslations((prev) => ({ ...prev, [idx]: out }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Перевод абзаца не удался.');
    } finally {
      setParaLoading(null);
    }
  }

  async function saveWord() {
    if (!wordResult) return;
    const entry: VocabWord = {
      id: uid(), word: wordResult.word, lemma: wordResult.lemma, translation: wordResult.translation,
      sentence: wordSheet?.sentence ?? '', bookTitle: currentBook?.title ?? '', createdAt: Date.now(),
    };
    await db.put('vocab', entry);
    setVocab((prev) => [entry, ...prev]);
    setNotice(`Слово «${entry.word}» сохранено в словарь.`);
  }

  function speak(word: string) {
    try {
      const u = new SpeechSynthesisUtterance(word);
      u.lang = 'en-US';
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } catch { /* no TTS */ }
  }

  const progress = currentBook && chapters.length
    ? Math.round(((chapterIdx + 1) / chapters.length) * 100)
    : 0;

  const btn = 'flex items-center gap-2 rounded-xl px-4 py-3 font-medium active:opacity-70';
  const inputCls = 'w-full rounded-xl border px-3 py-3 outline-none';

  return (
    <div className="mx-auto flex h-[100dvh] max-w-2xl flex-col" style={{ background: t.bg, color: t.text }}>
      <input
        ref={fileRef} type="file" accept=".epub,.fb2,.txt,.md" className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleImport(f); }}
      />

      {/* Header */}
      <header className="relative z-10 flex items-center gap-2 px-4 pb-2 pt-[calc(env(safe-area-inset-top)+1.25rem)]" style={{ background: t.bg }}>
        <BookOpen size={22} style={{ color: t.accent }} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold leading-tight">
            {tab === 'read' && currentBook ? currentBook.title : 'SmartReader AI'}
          </div>
          <div className="truncate text-xs" style={{ color: t.muted }}>
            {tab === 'read' && chapter ? chapter.title : 'Читалка с контекстным переводом'}
          </div>
        </div>
        {tab === 'read' && currentBook && (
          <>
            <button aria-label="Оглавление" className="rounded-lg p-2 active:opacity-60" onClick={() => setShowToc(true)}><List size={20} /></button>
            <button aria-label="Закладки" className="rounded-lg p-2 active:opacity-60" onClick={() => setShowBookmarks(true)}><Bookmark size={20} /></button>
            <button aria-label="Поставить закладку" className="rounded-lg p-2 active:opacity-60" onClick={() => void addBookmark()}><BookmarkPlus size={20} /></button>
          </>
        )}
      </header>

      {error && (
        <div className="mx-4 mb-2 flex items-start gap-2 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          <span className="flex-1">{error}</span>
          <button aria-label="Закрыть" onClick={() => setError('')}><X size={16} /></button>
        </div>
      )}
      {notice && (
        <div className="mx-4 mb-2 flex items-start gap-2 rounded-xl px-3 py-2 text-sm" style={{ background: t.surface, color: t.accent }}>
          <Check size={16} className="mt-0.5 shrink-0" />
          <span className="flex-1">{notice}</span>
          <button aria-label="Закрыть" onClick={() => setNotice('')}><X size={16} /></button>
        </div>
      )}

      {/* Content */}
      <main className="min-h-0 flex-1">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2" style={{ color: t.muted }}>
            <Loader2 className="animate-spin" size={20} /> Загружаю библиотеку…
          </div>
        ) : tab === 'read' ? (
          !currentBook || !chapter ? (
            <div className="flex h-full flex-col items-center justify-center gap-4 px-8 text-center">
              <BookOpen size={56} style={{ color: t.accent }} />
              <h1 className="text-2xl font-bold">Твоя читалка пуста</h1>
              <p style={{ color: t.muted }}>
                Скачай книгу из интернета (EPUB, FB2, TXT или MD) и добавь её сюда.
                Нажимай на английские слова — получишь перевод именно в контексте предложения, без подписки.
              </p>
              <button className={btn} style={{ background: t.accent, color: '#06231d' }} disabled={importing} onClick={() => fileRef.current?.click()}>
                {importing ? <Loader2 className="animate-spin" size={18} /> : <Upload size={18} />}
                Добавить книгу
              </button>
              {!settings.geminiKey && (
                <p className="text-sm" style={{ color: t.muted }}>
                  Для лучшего перевода вставь бесплатный ключ Gemini в Настройках.
                </p>
              )}
            </div>
          ) : (
            <div className="flex h-full flex-col">
              <div ref={scrollRef} onScroll={persistPosition} className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
                <h2 className="mb-4 mt-2 text-xl font-bold">{chapter.title}</h2>
                {chapter.paragraphs.map((para, pi) => {
                  const isBookmarked = bookmarks.some((b) => b.bookId === currentBook.id && b.chapterIdx === chapterIdx && b.paraIdx === pi);
                  return (
                  <div key={pi} data-para={pi} className="mb-4 rounded-r-xl py-1 pr-2"
                    style={isBookmarked ? { borderLeft: `3px solid ${t.accent}`, background: `${t.accent}14`, paddingLeft: 10 } : { borderLeft: '3px solid transparent', paddingLeft: 10 }}>
                    <p className="text-justify font-serif" style={{ fontSize: settings.fontSize, lineHeight: settings.lineHeight }}>
                      {para.split(/(\s+)/).map((token, ti) => {
                        const m = token.match(/^([^A-Za-zÀ-ÿ']*)([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]*)([^A-Za-zÀ-ÿ']*)$/);
                        if (!m) return <span key={ti}>{token}</span>;
                        const word = m[2];
                        const saved = savedSet.has(word.toLowerCase());
                        return (
                          <span key={ti}>
                            {m[1]}
                            <span
                              role="button"
                              className="cursor-pointer rounded px-0.5 active:opacity-60"
                              style={saved ? { background: `${t.accent}33`, textDecoration: 'underline', textDecorationColor: t.accent } : undefined}
                              onClick={() => void tapWord(word, para)}
                            >
                              {word}
                            </span>
                            {m[3]}
                          </span>
                        );
                      })}
                      {' '}
                      <button
                        aria-label="Перевести абзац"
                        className="inline-flex translate-y-1 rounded-md p-1 active:opacity-60"
                        style={{ color: t.accent }}
                        onClick={() => void translatePara(pi, para)}
                      >
                        {paraLoading === pi ? <Loader2 size={16} className="animate-spin" /> : <Languages size={16} />}
                      </button>
                      <button
                        aria-label={isBookmarked ? 'Снять закладку с абзаца' : 'Поставить закладку на этот абзац'}
                        className="inline-flex translate-y-1 rounded-md p-1 active:opacity-60"
                        style={{ color: t.accent, opacity: isBookmarked ? 1 : 0.45 }}
                        onClick={() => void toggleBookmarkAt(pi)}
                      >
                        <Bookmark size={16} fill={isBookmarked ? t.accent : 'none'} />
                      </button>
                    </p>
                    {paraTranslations[pi] && (
                      <p className="mt-2 rounded-xl px-3 py-2 text-[15px] leading-relaxed" style={{ background: t.surface, color: t.muted }}>
                        {paraTranslations[pi]}
                      </p>
                    )}
                  </div>
                  );
                })}
              </div>
              <div className="flex items-center gap-2 px-4 py-2" style={{ borderTop: `1px solid ${t.border}` }}>
                <button className="rounded-lg p-2 disabled:opacity-30" disabled={chapterIdx === 0} onClick={() => goChapter(chapterIdx - 1)} aria-label="Предыдущая глава">
                  <ChevronLeft size={22} />
                </button>
                <div className="flex-1">
                  <div className="h-1.5 overflow-hidden rounded-full" style={{ background: t.border }}>
                    <div className="h-full rounded-full" style={{ width: `${progress}%`, background: t.accent }} />
                  </div>
                  <div className="mt-1 text-center text-xs" style={{ color: t.muted }}>
                    Глава {chapterIdx + 1} из {chapters.length} · {progress}%
                  </div>
                </div>
                <button className="rounded-lg p-2 disabled:opacity-30" disabled={chapterIdx >= chapters.length - 1} onClick={() => goChapter(chapterIdx + 1)} aria-label="Следующая глава">
                  <ChevronRight size={22} />
                </button>
              </div>
            </div>
          )
        ) : tab === 'library' ? (
          <div className="h-full overflow-y-auto px-4 pb-6">
            <button className={`${btn} mb-4 w-full justify-center`} style={{ background: t.accent, color: '#06231d' }} disabled={importing} onClick={() => fileRef.current?.click()}>
              {importing ? <Loader2 className="animate-spin" size={18} /> : <Plus size={18} />} Добавить книгу (EPUB, FB2, TXT, MD)
            </button>
            {books.length === 0 ? (
              <p className="text-center" style={{ color: t.muted }}>Книг пока нет. Добавь первую кнопкой выше.</p>
            ) : books.map((b) => (
              <div key={b.id} className="mb-3 flex items-center gap-3 rounded-2xl p-4" style={{ background: t.surface }}>
                <button className="min-w-0 flex-1 text-left" onClick={() => void openBook(b)}>
                  <div className="truncate font-semibold">{b.title}</div>
                  <div className="truncate text-sm" style={{ color: t.muted }}>
                    {b.author ? `${b.author} · ` : ''}{b.chapterCount} глав · глава {(b.chapterIdx ?? 0) + 1}
                  </div>
                </button>
                <button aria-label="Удалить книгу" className="rounded-lg p-2 text-red-400 active:opacity-60" onClick={() => void removeBook(b)}>
                  <Trash2 size={18} />
                </button>
              </div>
            ))}
          </div>
        ) : tab === 'vocab' ? (
          <div className="h-full overflow-y-auto px-4 pb-6">
            <div className="mb-4 flex gap-2">
              <button
                className={`${btn} flex-1 justify-center`} style={{ background: t.surface }}
                disabled={vocab.length === 0}
                onClick={() => download('smartreader-words.txt', vocab.map((v) => `${v.lemma}\t${v.translation}`).join('\n'), 'text/plain;charset=utf-8')}
              >
                <Download size={16} /> TXT для ReWord
              </button>
              <button
                className={`${btn} flex-1 justify-center`} style={{ background: t.surface }}
                disabled={vocab.length === 0}
                onClick={() => download('smartreader-words.csv',
                  'word,lemma,translation,sentence,book\n' + vocab.map((v) => [v.word, v.lemma, v.translation, v.sentence, v.bookTitle].map((x) => `"${x.replace(/"/g, '""')}"`).join(',')).join('\n'),
                  'text/csv;charset=utf-8')}
              >
                <Download size={16} /> CSV
              </button>
            </div>
            {vocab.length === 0 ? (
              <p className="text-center" style={{ color: t.muted }}>
                Слов пока нет. Нажимай на слова в книге и сохраняй кнопкой «+».
              </p>
            ) : vocab.map((v) => (
              <div key={v.id} className="mb-3 rounded-2xl p-4" style={{ background: t.surface }}>
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <span className="font-semibold">{v.word}</span>
                    {v.lemma !== v.word.toLowerCase() && <span style={{ color: t.muted }}> ({v.lemma})</span>}
                    <span> — {v.translation}</span>
                    {v.sentence && <div className="mt-1 text-sm italic" style={{ color: t.muted }}>{v.sentence}</div>}
                  </div>
                  <button aria-label="Удалить слово" className="rounded-lg p-1 text-red-400 active:opacity-60"
                    onClick={() => { void db.del('vocab', v.id); setVocab((prev) => prev.filter((x) => x.id !== v.id)); }}>
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="h-full overflow-y-auto px-4 pb-8">
            <h2 className="mb-3 text-lg font-bold">Перевод</h2>
            <div className="mb-4 rounded-2xl p-4" style={{ background: t.surface }}>
              <label className="mb-1 block text-sm" style={{ color: t.muted }}>Сервис перевода</label>
              <div className="mb-4 flex gap-2">
                {([['gemini', 'Gemini (контекст)'], ['google', 'Google Translate']] as Array<[Service, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    className="flex-1 rounded-xl px-3 py-2.5 text-sm font-medium"
                    style={settings.service === value
                      ? { background: t.accent, color: '#06231d' }
                      : { background: t.bg, color: t.muted, border: `1px solid ${t.border}` }}
                    onClick={() => setSettings((s) => ({ ...s, service: value }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="mb-1 block text-sm" style={{ color: t.muted }}>Бесплатный ключ Gemini API</label>
              <input
                className={inputCls}
                style={{ background: t.bg, borderColor: t.border, color: t.text }}
                type="password" autoComplete="off" placeholder="AIza…"
                value={settings.geminiKey}
                onChange={(e) => setSettings((s) => ({ ...s, geminiKey: e.target.value }))}
              />
              <p className="mt-2 text-sm" style={{ color: t.muted }}>
                Ключ бесплатный: открой{' '}
                <a className="underline" style={{ color: t.accent }} href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
                  aistudio.google.com/apikey
                </a>
                , нажми Create API key и вставь сюда. Ключ хранится только на этом устройстве.
              </p>
              <div className="mt-3 flex items-center gap-2">
                <button
                  className={`${btn} text-sm`} style={{ background: t.bg, border: `1px solid ${t.border}` }}
                  onClick={async () => {
                    setKeyTest('Проверяю…');
                    try {
                      await testGeminiKey(settings.geminiKey.trim());
                      setKeyTest('Ключ работает ✓');
                    } catch (e) {
                      setKeyTest(e instanceof Error ? e.message : 'Ключ не работает.');
                    }
                  }}
                >
                  Проверить ключ
                </button>
                {keyTest && <span className="text-sm" style={{ color: t.muted }}>{keyTest}</span>}
              </div>
              <label className="mb-1 mt-4 block text-sm" style={{ color: t.muted }}>Модель Gemini</label>
              <select
                className={inputCls}
                style={{ background: t.bg, borderColor: t.border, color: t.text }}
                value={settings.model}
                onChange={(e) => setSettings((s) => ({ ...s, model: e.target.value }))}
              >
                <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite (рекомендуется)</option>
                <option value="gemini-3.8-flash">gemini-3.8-flash</option>
                <option value="gemini-2.5-flash-lite">gemini-2.5-flash-lite</option>
              </select>
              <p className="mt-3 text-sm" style={{ color: t.muted }}>
                Без ключа приложение попробует Google Translate, но он может не ответить из браузера.
                Gemini даёт перевод слова именно в контексте предложения.
              </p>
            </div>

            <h2 className="mb-3 text-lg font-bold">Чтение</h2>
            <div className="rounded-2xl p-4" style={{ background: t.surface }}>
              <label className="mb-1 block text-sm" style={{ color: t.muted }}>Тема</label>
              <div className="mb-4 flex gap-2">
                {([['dark', 'Тёмная'], ['light', 'Светлая'], ['sepia', 'Сепия']] as Array<[Theme, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    className="flex-1 rounded-xl px-3 py-2.5 text-sm font-medium"
                    style={settings.theme === value
                      ? { background: t.accent, color: '#06231d' }
                      : { background: t.bg, color: t.muted, border: `1px solid ${t.border}` }}
                    onClick={() => setSettings((s) => ({ ...s, theme: value }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="mb-1 block text-sm" style={{ color: t.muted }}>Размер шрифта: {settings.fontSize}px</label>
              <input type="range" min={15} max={26} step={1} className="mb-4 w-full" value={settings.fontSize}
                onChange={(e) => setSettings((s) => ({ ...s, fontSize: Number(e.target.value) }))} />
              <label className="mb-1 block text-sm" style={{ color: t.muted }}>Межстрочный интервал: {settings.lineHeight.toFixed(2)}</label>
              <input type="range" min={1.3} max={2.1} step={0.05} className="w-full" value={settings.lineHeight}
                onChange={(e) => setSettings((s) => ({ ...s, lineHeight: Number(e.target.value) }))} />
            </div>
            <p className="mt-4 text-center text-xs" style={{ color: t.muted }}>
              SmartReader AI · книги и слова хранятся только на этом устройстве
            </p>
          </div>
        )}
      </main>

      {/* Bottom tabs */}
      <nav
        className="flex px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1"
        style={{ borderTop: `1px solid ${t.border}`, background: t.surface }}
      >
        {([
          ['read', Home, 'Чтение'],
          ['library', Library, 'Библиотека'],
          ['vocab', Languages, 'Словарь'],
          ['settings', SettingsIcon, 'Настройки'],
        ] as Array<[Tab, typeof Home, string]>).map(([value, Icon, label]) => (
          <button
            key={value}
            className="flex flex-1 flex-col items-center gap-0.5 rounded-xl py-1.5 text-xs"
            style={{ color: tab === value ? t.accent : t.muted }}
            onClick={() => setTab(value)}
          >
            <Icon size={22} />
            {label}
          </button>
        ))}
      </nav>

      {/* TOC sheet */}
      {showToc && (
        <Sheet t={t} title="Оглавление" onClose={() => setShowToc(false)}>
          {chapters.map((c, i) => (
            <button
              key={c.id}
              className="block w-full rounded-xl px-3 py-2.5 text-left"
              style={i === chapterIdx ? { background: `${t.accent}22`, color: t.accent } : undefined}
              onClick={() => { goChapter(i); setShowToc(false); }}
            >
              {i + 1}. {c.title}
            </button>
          ))}
        </Sheet>
      )}

      {/* Bookmarks sheet */}
      {showBookmarks && (
        <Sheet t={t} title="Закладки" onClose={() => setShowBookmarks(false)}>
          {bookBookmarks.length === 0 ? (
            <p style={{ color: t.muted }}>Закладок нет. Поставь кнопкой с закладкой и плюсом сверху.</p>
          ) : bookBookmarks.map((b) => (
            <div key={b.id} className="mb-2 flex items-start gap-2 rounded-xl p-3" style={{ background: t.bg }}>
              <button
                className="min-w-0 flex-1 text-left"
                onClick={() => {
                  if (currentBook) void openBook(currentBook, { chapterIdx: b.chapterIdx, paraIdx: b.paraIdx });
                  setShowBookmarks(false);
                }}
              >
                <div className="text-sm font-medium">Глава {b.chapterIdx + 1} · {new Date(b.createdAt).toLocaleDateString('ru-RU')}</div>
                <div className="truncate text-sm" style={{ color: t.muted }}>{b.snippet}…</div>
              </button>
              <button aria-label="Удалить закладку" className="rounded-lg p-1 text-red-400"
                onClick={() => { void db.del('bookmarks', b.id); setBookmarks((prev) => prev.filter((x) => x.id !== b.id)); }}>
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </Sheet>
      )}

      {/* Word sheet */}
      {wordSheet && (
        <div className="fixed inset-0 z-40 flex items-end bg-black/50" onClick={() => setWordSheet(null)}>
          <div
            className="max-h-[75dvh] w-full overflow-y-auto rounded-t-3xl p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
            style={{ background: t.surface, color: t.text }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-1 flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <span className="text-2xl font-bold">{wordSheet.word}</span>
                {wordResult?.transcription && <span className="ml-2" style={{ color: t.muted }}>/{wordResult.transcription}/</span>}
                {wordResult?.pos && <span className="ml-2 text-sm italic" style={{ color: t.muted }}>{wordResult.pos}</span>}
              </div>
              <button aria-label="Озвучить" className="rounded-full p-2" style={{ background: t.bg, color: t.accent }} onClick={() => speak(wordSheet.word)}>
                <Volume2 size={20} />
              </button>
              <button aria-label="Сохранить слово" className="rounded-full p-2 disabled:opacity-40" style={{ background: t.accent, color: '#06231d' }} disabled={!wordResult} onClick={() => void saveWord()}>
                <Plus size={20} />
              </button>
              <button aria-label="Закрыть" className="rounded-full p-2" style={{ background: t.bg }} onClick={() => setWordSheet(null)}>
                <X size={20} />
              </button>
            </div>
            {wordLoading ? (
              <div className="flex items-center gap-2 py-4" style={{ color: t.muted }}>
                <Loader2 className="animate-spin" size={18} /> Перевожу в контексте…
              </div>
            ) : wordError ? (
              <div className="py-2">
                <p className="text-red-300">{wordError}</p>
                <button className={`${btn} mt-3 text-sm`} style={{ background: t.bg, border: `1px solid ${t.border}` }}
                  onClick={() => { setWordSheet(null); setTab('settings'); }}>
                  Открыть настройки перевода
                </button>
              </div>
            ) : wordResult && (
              <>
                <div className="text-xl font-semibold" style={{ color: t.accent }}>{wordResult.translation}</div>
                {wordResult.lemma && wordResult.lemma !== wordSheet.word.toLowerCase() && (
                  <div className="mt-1 text-sm" style={{ color: t.muted }}>Начальная форма: {wordResult.lemma}</div>
                )}
                <div className="mt-4 rounded-xl p-3" style={{ background: t.bg }}>
                  <div className="text-sm italic">{wordSheet.sentence}</div>
                  {wordResult.sentenceTranslation && (
                    <div className="mt-1 text-sm" style={{ color: t.muted }}>{wordResult.sentenceTranslation}</div>
                  )}
                </div>
                <div className="mt-2 text-xs" style={{ color: t.muted }}>
                  {wordResult.source === 'gemini' ? 'Gemini · перевод в контексте' : 'Google Translate'}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Sheet({ t, title, onClose, children }: {
  t: (typeof themes)[Theme]; title: string; onClose: () => void; children: React.ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-40 flex items-end bg-black/50" onClick={onClose}>
      <div
        className="max-h-[80dvh] w-full overflow-y-auto rounded-t-3xl p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
        style={{ background: t.surface, color: t.text }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center">
          <h3 className="flex-1 text-lg font-bold">{title}</h3>
          <button aria-label="Закрыть" className="rounded-full p-2" style={{ background: t.bg }} onClick={onClose}><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}
