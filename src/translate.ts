import { db, type CacheEntry } from './db';

export interface WordResult {
  word: string;
  lemma: string;
  pos: string;
  transcription: string;
  translation: string;
  sentenceTranslation: string;
  source: 'gemini' | 'google';
}

export type Service = 'gemini' | 'google';

async function cached<T>(key: string, produce: () => Promise<T>): Promise<T> {
  const hit = await db.get<CacheEntry>('cache', key).catch(() => undefined);
  if (hit) {
    try { return JSON.parse(hit.value) as T; } catch { /* re-fetch */ }
  }
  const value = await produce();
  await db.put('cache', { key, value: JSON.stringify(value), createdAt: Date.now() }).catch(() => undefined);
  return value;
}

function friendlyGeminiError(status: number, body: string): Error {
  if (status === 400 && /API key/i.test(body)) return new Error('Gemini отклонил ключ. Проверь, что вставлен именно API-ключ из AI Studio, без пробелов.');
  if (status === 403) return new Error('Gemini запретил запрос (403). Возможно, ключ ограничен или API не включён для проекта.');
  if (status === 429) return new Error('Лимит бесплатного Gemini исчерпан на сейчас (429). Подожди минуту или переключись на Google Translate в настройках.');
  return new Error(`Gemini вернул ошибку ${status}. Попробуй ещё раз или смени сервис в настройках.`);
}

async function geminiGenerate(apiKey: string, model: string, prompt: string): Promise<string> {
  const models = Array.from(new Set([model, 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash-lite']));
  let lastError: Error | null = null;
  for (const m of models) {
    try { return await geminiGenerateOne(apiKey, m, prompt); }
    catch (e) {
      lastError = e as Error;
      if (!/404/.test(lastError.message)) throw lastError;
    }
  }
  throw lastError ?? new Error('Gemini не ответил.');
}

async function geminiGenerateOne(apiKey: string, model: string, prompt: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
        }),
      }
    );
  } catch {
    throw new Error('Нет соединения с Gemini. Проверь интернет и попробуй ещё раз.');
  }
  if (!res.ok) throw friendlyGeminiError(res.status, await res.text().catch(() => ''));
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  if (!text) throw new Error('Gemini вернул пустой ответ. Попробуй ещё раз.');
  return text;
}

export async function testGeminiKey(apiKey: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
  } catch {
    throw new Error('Нет соединения с Gemini. Проверь интернет.');
  }
  if (!res.ok) throw friendlyGeminiError(res.status, await res.text().catch(() => ''));
}

async function googleTranslate(text: string): Promise<string> {
  const attempts: Array<() => Promise<string>> = [
    async () => {
      const res = await fetch(
        `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ru&dt=t&q=${encodeURIComponent(text)}`
      );
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as unknown;
      const chunks = Array.isArray(data) && Array.isArray(data[0]) ? (data[0] as unknown[]) : [];
      const out = chunks.map((c) => (Array.isArray(c) ? String(c[0] ?? '') : '')).join('');
      if (!out) throw new Error('empty');
      return out;
    },
    async () => {
      const res = await fetch(
        `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=ru&q=${encodeURIComponent(text)}`
      );
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as unknown;
      const out = Array.isArray(data) ? String(data[0] ?? '') : '';
      if (!out) throw new Error('empty');
      return out;
    },
    async () => {
      const res = await fetch(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text.slice(0, 480))}&langpair=en|ru`
      );
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { responseData?: { translatedText?: string } };
      const out = data.responseData?.translatedText ?? '';
      if (!out || /MYMEMORY WARNING/i.test(out)) throw new Error('quota');
      return out;
    },
  ];
  for (const attempt of attempts) {
    try { return await attempt(); } catch { /* try next free endpoint */ }
  }
  throw new Error('Бесплатный перевод сейчас не ответил. Проверь интернет и нажми слово ещё раз — или вставь бесплатный ключ Gemini в Настройках, с ним надёжнее.');
}

export function translateWord(
  service: Service, apiKey: string, model: string, word: string, sentence: string
): Promise<WordResult> {
  const key = `w:${service}:${word.toLowerCase()}|${sentence}`;
  return cached(key, async () => {
    if (service === 'gemini') {
      if (!apiKey) throw new Error('Сначала вставь бесплатный ключ Gemini в Настройки → Перевод.');
      const prompt =
        `Ты переводчик для читающего подростка. Английское слово "${word}" встретилось в предложении: "${sentence}"\n` +
        `Дай ТОЛЬКО один точный русский перевод этого слова именно в этом контексте. Не давай список словарных вариантов.\n` +
        `Ответь строго JSON без markdown: {"lemma":"начальная форма слова","pos":"часть речи по-русски","transcription":"транскрипция IPA","translation":"один перевод в контексте","sentenceTranslation":"перевод всего предложения на русский"}`;
      const raw = await geminiGenerate(apiKey, model, prompt);
      let parsed: Partial<WordResult>;
      try {
        parsed = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()) as Partial<WordResult>;
      } catch {
        throw new Error('Gemini ответил в неожиданном формате. Нажми слово ещё раз.');
      }
      return {
        word,
        lemma: parsed.lemma || word.toLowerCase(),
        pos: parsed.pos || '',
        transcription: parsed.transcription || '',
        translation: parsed.translation || '',
        sentenceTranslation: parsed.sentenceTranslation || '',
        source: 'gemini' as const,
      };
    }
    const [translation, sentenceTranslation] = await Promise.all([
      googleTranslate(word),
      googleTranslate(sentence),
    ]);
    return { word, lemma: word.toLowerCase(), pos: '', transcription: '', translation, sentenceTranslation, source: 'google' as const };
  });
}

export function translateParagraph(
  service: Service, apiKey: string, model: string, paragraph: string
): Promise<string> {
  const key = `p:${service}:${paragraph}`;
  return cached(key, async () => {
    if (service === 'gemini') {
      if (!apiKey) throw new Error('Сначала вставь бесплатный ключ Gemini в Настройки → Перевод.');
      const prompt =
        `Переведи абзац с английского на русский естественно и точно, сохраняя смысл. ` +
        `Ответь строго JSON: {"translation":"перевод"}\n\nАбзац: "${paragraph}"`;
      const raw = await geminiGenerate(apiKey, model, prompt);
      try {
        const parsed = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()) as { translation?: string };
        if (parsed.translation) return parsed.translation;
      } catch { /* fall through */ }
      return raw;
    }
    return googleTranslate(paragraph);
  });
}
