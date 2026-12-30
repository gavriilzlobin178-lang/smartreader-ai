import JSZip from 'jszip';

export interface ParsedChapter { title: string; paragraphs: string[] }
export interface ParsedBook { title: string; author: string; chapters: ParsedChapter[] }

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

function paragraphsFromHtml(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style').forEach((n) => n.remove());
  const blocks = Array.from(doc.querySelectorAll('p,h1,h2,h3,h4,li,blockquote'));
  let paras = blocks.map((b) => clean(b.textContent ?? '')).filter((t) => t.length > 1);
  if (paras.length === 0) {
    const text = clean(doc.body?.textContent ?? '');
    paras = text ? [text] : [];
  }
  return paras;
}

function chapterTitleFromHtml(html: string, fallback: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const h = doc.querySelector('h1,h2,h3,title');
  const t = clean(h?.textContent ?? '');
  return t && t.length < 120 ? t : fallback;
}

async function parseEpub(file: File): Promise<ParsedBook> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) throw new Error('Это не похоже на EPUB: нет META-INF/container.xml.');
  const container = new DOMParser().parseFromString(await containerFile.async('text'), 'application/xml');
  const opfPath = container.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB повреждён: не найден файл содержания (OPF).');
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error('EPUB повреждён: OPF не открывается.');
  const opf = new DOMParser().parseFromString(await opfFile.async('text'), 'application/xml');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const title = clean(opf.getElementsByTagName('dc:title')[0]?.textContent ?? '') || file.name.replace(/\.epub$/i, '');
  const author = clean(opf.getElementsByTagName('dc:creator')[0]?.textContent ?? '');
  const manifest = new Map<string, string>();
  opf.querySelectorAll('manifest item').forEach((it) => {
    const id = it.getAttribute('id'); const href = it.getAttribute('href');
    if (id && href) manifest.set(id, href);
  });
  const spineIds = Array.from(opf.querySelectorAll('spine itemref'))
    .map((r) => r.getAttribute('idref'))
    .filter((x): x is string => !!x);
  const chapters: ParsedChapter[] = [];
  for (const id of spineIds) {
    const href = manifest.get(id);
    if (!href) continue;
    const path = decodeURIComponent(base + href).replace(/\/\.\//g, '/');
    const entry = zip.file(path) ?? zip.file(decodeURIComponent(href));
    if (!entry) continue;
    const html = await entry.async('text');
    let paragraphs = paragraphsFromHtml(html);
    if (paragraphs.join(' ').length < 40) continue;
    const title = chapterTitleFromHtml(html, `Глава ${chapters.length + 1}`);
    if (paragraphs[0] === title && paragraphs.length > 1) paragraphs = paragraphs.slice(1);
    chapters.push({ title, paragraphs });
  }
  if (chapters.length === 0) throw new Error('В EPUB не нашлось читаемого текста.');
  return { title, author, chapters };
}

async function parseFb2(file: File): Promise<ParsedBook> {
  const text = await decodeText(file);
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const title = clean(doc.querySelector('book-title')?.textContent ?? '') || file.name.replace(/\.fb2$/i, '');
  const first = clean(doc.querySelector('author first-name')?.textContent ?? '');
  const last = clean(doc.querySelector('author last-name')?.textContent ?? '');
  const sections = Array.from(doc.querySelectorAll('body > section'));
  const chapters: ParsedChapter[] = [];
  const walk = (sec: Element, depth: number) => {
    const t = clean(sec.querySelector(':scope > title')?.textContent ?? '');
    const paras = Array.from(sec.querySelectorAll(':scope > p')).map((p) => clean(p.textContent ?? '')).filter(Boolean);
    if (paras.length) chapters.push({ title: t || `Глава ${chapters.length + 1}`, paragraphs: paras });
    if (depth < 2) sec.querySelectorAll(':scope > section').forEach((s) => walk(s, depth + 1));
  };
  sections.forEach((s) => walk(s, 0));
  if (chapters.length === 0) {
    const paras = Array.from(doc.querySelectorAll('body p')).map((p) => clean(p.textContent ?? '')).filter(Boolean);
    if (paras.length) chapters.push({ title: 'Книга', paragraphs: paras });
  }
  if (chapters.length === 0) throw new Error('В FB2 не нашлось читаемого текста.');
  return { title, author: clean(`${first} ${last}`), chapters };
}

async function decodeText(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1251').decode(buf);
  }
}

async function parseText(file: File): Promise<ParsedBook> {
  const raw = await decodeText(file);
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const headingRe = /^(#{1,3}\s+.+|chapter\s+[\divxlc]+.*|глава\s+[\divxlc]+.*|\d{1,3}\.\s+\S.*)$/i;
  const chapters: ParsedChapter[] = [];
  let current: ParsedChapter = { title: 'Начало', paragraphs: [] };
  let buf: string[] = [];
  const flushBuf = () => {
    const p = clean(buf.join(' '));
    if (p) current.paragraphs.push(p);
    buf = [];
  };
  const flushChapter = () => {
    flushBuf();
    if (current.paragraphs.length) chapters.push(current);
  };
  for (const line of lines) {
    const t = line.trim();
    if (t && headingRe.test(t) && t.length < 100) {
      flushChapter();
      current = { title: t.replace(/^#+\s*/, ''), paragraphs: [] };
    } else if (!t) {
      flushBuf();
    } else {
      buf.push(t.replace(/^#+\s*/, ''));
    }
  }
  flushChapter();
  // Split very long chapters into readable chunks.
  const chunked: ParsedChapter[] = [];
  for (const ch of chapters) {
    if (ch.paragraphs.length <= 80) { chunked.push(ch); continue; }
    for (let i = 0; i < ch.paragraphs.length; i += 60) {
      chunked.push({ title: i === 0 ? ch.title : `${ch.title} (продолжение)`, paragraphs: ch.paragraphs.slice(i, i + 60) });
    }
  }
  if (chunked.length === 0) throw new Error('Файл пустой или текст не распознался.');
  return { title: file.name.replace(/\.(txt|md)$/i, ''), author: '', chapters: chunked };
}

export async function parseBookFile(file: File): Promise<ParsedBook> {
  const name = file.name.toLowerCase();
  if (name.endsWith('.epub')) return parseEpub(file);
  if (name.endsWith('.fb2')) return parseFb2(file);
  if (name.endsWith('.txt') || name.endsWith('.md')) return parseText(file);
  throw new Error('Поддерживаются EPUB, FB2, TXT и MD. Этот формат не подойдёт.');
}
