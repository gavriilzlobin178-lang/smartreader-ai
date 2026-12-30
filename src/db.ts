export interface Book {
  id: string;
  title: string;
  author: string;
  addedAt: number;
  chapterCount: number;
  chapterIdx: number;
  scrollRatio: number;
  lastOpenedAt: number;
}
export interface Chapter {
  id: string;
  bookId: string;
  idx: number;
  title: string;
  paragraphs: string[];
}
export interface Bookmark {
  id: string;
  bookId: string;
  chapterIdx: number;
  paraIdx: number;
  snippet: string;
  createdAt: number;
}
export interface VocabWord {
  id: string;
  word: string;
  lemma: string;
  translation: string;
  sentence: string;
  bookTitle: string;
  createdAt: number;
}
export interface CacheEntry {
  key: string;
  value: string;
  createdAt: number;
}

const DB_NAME = 'smartreader-ai';
const STORES = ['books', 'chapters', 'bookmarks', 'vocab', 'cache'] as const;
type Store = (typeof STORES)[number];

let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of STORES) {
          if (!db.objectStoreNames.contains(s)) {
            db.createObjectStore(s, { keyPath: s === 'cache' ? 'key' : 'id' });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new Error('Не удалось открыть локальное хранилище (IndexedDB).'));
    });
  }
  return dbPromise;
}

function tx<T>(store: Store, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('Ошибка хранилища.'));
        t.onerror = () => reject(t.error ?? new Error('Ошибка хранилища.'));
      })
  );
}

export const db = {
  put: <T>(store: Store, value: T) => tx(store, 'readwrite', (s) => s.put(value as never)),
  get: <T>(store: Store, key: string) => tx<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>),
  all: <T>(store: Store) => tx<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>),
  del: (store: Store, key: string) => tx(store, 'readwrite', (s) => s.delete(key)),
};

export async function deleteBookCascade(bookId: string) {
  const [chapters, bookmarks] = await Promise.all([db.all<Chapter>('chapters'), db.all<Bookmark>('bookmarks')]);
  await Promise.all([
    ...chapters.filter((c) => c.bookId === bookId).map((c) => db.del('chapters', c.id)),
    ...bookmarks.filter((b) => b.bookId === bookId).map((b) => db.del('bookmarks', b.id)),
    db.del('books', bookId),
  ]);
}
