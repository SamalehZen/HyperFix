import 'server-only';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_PDF_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_MAX_TOTAL_PAGES = 20;
const DEFAULT_DPI = 150;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 8;

export type PdfImageFilePart = {
  type: 'file';
  mediaType: 'image/png';
  filename: string;
  url: string;
};

export type PdfTextPart = {
  type: 'text';
  text: string;
};

export type PdfContentPart = PdfImageFilePart | PdfTextPart;

type CachedPdfImages = {
  expiresAt: number;
  parts: PdfContentPart[];
};

const pdfImageCache = new Map<string, CachedPdfImages>();

function readPositiveInt(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

export function getPdfImageOptions() {
  return {
    maxPagesPerPdf: readPositiveInt(process.env.PDF_TO_IMAGES_MAX_PAGES, DEFAULT_MAX_PAGES, 50),
    maxTotalPages: readPositiveInt(
      process.env.PDF_TO_IMAGES_MAX_TOTAL_PAGES,
      DEFAULT_MAX_TOTAL_PAGES,
      100,
    ),
    dpi: readPositiveInt(process.env.PDF_TO_IMAGES_DPI, DEFAULT_DPI, 300),
    command: process.env.PDF_TO_IMAGES_COMMAND?.trim() || 'pdftoppm',
  };
}

export function isPdfFilePart(part: unknown): part is Record<string, any> & { type: 'file' } {
  if (!part || typeof part !== 'object') return false;
  const value = part as Record<string, any>;
  if (value.type !== 'file') return false;
  const mediaType = String(value.mediaType ?? value.contentType ?? '').toLowerCase();
  const filename = String(value.filename ?? value.name ?? '');
  const url = String(value.url ?? '');
  return (
    mediaType === 'application/pdf' ||
    /\.pdf(?:$|[?#])/i.test(filename) ||
    /^data:application\/pdf(?:;|,)/i.test(url) ||
    /\.pdf(?:$|[?#])/i.test(url)
  );
}

function decodeDataUrl(url: string): Buffer {
  const match = /^data:application\/pdf(?:;base64)?,(.*)$/is.exec(url);
  if (!match) throw new Error('Le PDF joint utilise une data URL invalide.');
  const isBase64 = /;base64/i.test(url.slice(0, url.indexOf(',')));
  return isBase64 ? Buffer.from(match[1]!, 'base64') : Buffer.from(decodeURIComponent(match[1]!), 'utf8');
}

async function downloadPdfBytes(url: string): Promise<Buffer> {
  if (url.startsWith('data:')) return decodeDataUrl(url);

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('URL de PDF invalide.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Seuls les PDF HTTPS/HTTP peuvent être convertis.');
  }

  const allowedHosts = process.env.PDF_ALLOWED_HOSTS?.split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (allowedHosts?.length && !allowedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new Error(`Hôte PDF non autorisé : ${parsed.hostname}`);
  }

  const response = await fetch(parsed, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Téléchargement du PDF impossible (${response.status}).`);

  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (contentLength > MAX_PDF_BYTES) throw new Error('Le PDF dépasse la limite de 15 Mo.');

  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error('Le PDF est vide.');
  if (bytes.length > MAX_PDF_BYTES) throw new Error('Le PDF dépasse la limite de 15 Mo.');
  return bytes;
}

function pageNumber(filename: string): number {
  const match = /-(\d+)\.png$/i.exec(filename);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function cachePdfParts(cacheKey: string, parts: PdfContentPart[], now: number) {
  pdfImageCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, parts });
  if (pdfImageCache.size > CACHE_MAX_ENTRIES) {
    const oldest = pdfImageCache.keys().next().value;
    if (oldest) pdfImageCache.delete(oldest);
  }
}

async function extractPdfTextWithJs(
  bytes: Buffer,
  originalName: string,
  maxPages: number,
): Promise<{ text: string; pageCount: number }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    disableFontFace: true,
  });
  const document = await task.promise;
  try {
    const pageCount = Math.min(document.numPages, maxPages);
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const lines: string[] = [];
      let current = '';
      for (const item of content.items as Array<Record<string, any>>) {
        if (typeof item.str !== 'string') continue;
        current += item.str;
        if (item.hasEOL) {
          lines.push(current.trimEnd());
          current = '';
        }
      }
      if (current.trim()) lines.push(current.trimEnd());
      pages.push(`--- Page ${pageNumber} ---\n${lines.join('\n').trim()}`);
      page.cleanup?.();
    }
    const text = pages.join('\n\n').trim();
    const body = text.replace(/--- Page \d+ ---/g, '').trim();
    if (!body) throw new Error('aucun texte extractible (PDF probablement scanné)');
    return { text: `[PDF « ${originalName} » : ${pageCount} page(s) extraites en texte par pdfjs.]\n\n${text}`, pageCount };
  } finally {
    await task.destroy().catch(() => {});
  }
}

async function renderPdfWithJs(
  bytes: Buffer,
  originalName: string,
  maxPages: number,
  dpi: number,
): Promise<PdfImageFilePart[]> {
  const scale = Math.max(1, Math.min(dpi / 72, 3));
  const { pdf } = await import('pdf-to-img');
  const document = await pdf(bytes, { scale, format: 'png' });
  try {
    if (!document.length) throw new Error('Le PDF ne contient aucune page.');
    const count = Math.min(document.length, maxPages);
    const baseName = originalName.replace(/\.pdf$/i, '') || 'document';
    const parts: PdfImageFilePart[] = [];
    for (let page = 1; page <= count; page += 1) {
      const image = await document.getPage(page);
      parts.push({
        type: 'file',
        mediaType: 'image/png',
        filename: `${baseName}-page-${page}.png`,
        url: `data:image/png;base64,${Buffer.from(image).toString('base64')}`,
      });
    }
    return parts;
  } finally {
    await document.destroy().catch(() => {});
  }
}

export async function pdfUrlToImageParts(
  url: string,
  originalName: string,
  options?: { maxPages?: number; dpi?: number; command?: string },
): Promise<PdfContentPart[]> {
  const defaults = getPdfImageOptions();
  const maxPages = options?.maxPages ?? defaults.maxPagesPerPdf;
  const dpi = options?.dpi ?? defaults.dpi;
  const command = options?.command ?? defaults.command;
  const cacheKey = `${url}|${maxPages}|${dpi}|${command}`;
  const now = Date.now();
  const cached = pdfImageCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.parts;

  const bytes = await downloadPdfBytes(url);
  let pdftoppmError = 'inconnue';
  const dir = await mkdtemp(join(tmpdir(), 'hyperfix-pdf-'));
  try {
    const inputPath = join(dir, 'input.pdf');
    const outputPrefix = join(dir, 'page');
    await writeFile(inputPath, bytes);

    try {
      await execFileAsync(
        command,
        ['-png', '-r', String(dpi), '-f', '1', '-l', String(maxPages), inputPath, outputPrefix],
        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      );

      const files = (await readdir(dir))
        .filter((name) => /^page-\d+\.png$/i.test(name))
        .sort((a, b) => pageNumber(a) - pageNumber(b));

      if (!files.length) throw new Error('pdftoppm n’a généré aucune image pour ce PDF.');

      const baseName = originalName.replace(/\.pdf$/i, '') || 'document';
      const parts: PdfContentPart[] = [];
      for (const file of files) {
        const page = pageNumber(file);
        const image = await readFile(join(dir, file));
        parts.push({
          type: 'file',
          mediaType: 'image/png',
          filename: `${baseName}-page-${page}.png`,
          url: `data:image/png;base64,${image.toString('base64')}`,
        });
      }

      cachePdfParts(cacheKey, parts, now);
      return parts;
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        pdftoppmError = `commande « ${command} » introuvable`;
      } else {
        pdftoppmError = String(error?.stderr || error?.message || error).trim().slice(0, 300);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  let renderError = 'inconnue';
  try {
    const parts = await renderPdfWithJs(bytes, originalName, maxPages, dpi);
    cachePdfParts(cacheKey, parts, now);
    return parts;
  } catch (error) {
    renderError = error instanceof Error ? error.message : String(error);
  }

  try {
    const extracted = await extractPdfTextWithJs(bytes, originalName, maxPages);
    const parts: PdfContentPart[] = [{ type: 'text', text: extracted.text }];
    cachePdfParts(cacheKey, parts, now);
    return parts;
  } catch (error) {
    const textError = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Conversion PDF impossible (pdftoppm: ${pdftoppmError}; rendu image: ${renderError}; extraction texte: ${textError})`,
    );
  }
}

export function hasPdfAttachments(messages: Array<{ parts?: any[] }>): boolean {
  return messages.some(
    (message) => Array.isArray(message.parts) && message.parts.some((part) => isPdfFilePart(part)),
  );
}

export async function expandPdfPartsInMessages<T extends { parts?: any[] }>(
  messages: T[],
  options: {
    maxPagesPerPdf?: number;
    maxTotalPages?: number;
    dpi?: number;
    command?: string;
    fallbackToOriginal?: boolean;
  } = {},
): Promise<{ messages: T[]; convertedPdfs: number; totalPages: number }> {
  const defaults = getPdfImageOptions();
  const maxPagesPerPdf = options.maxPagesPerPdf ?? defaults.maxPagesPerPdf;
  const maxTotalPages = options.maxTotalPages ?? defaults.maxTotalPages;
  const dpi = options.dpi ?? defaults.dpi;
  const command = options.command ?? defaults.command;
  let convertedPdfs = 0;
  let totalPages = 0;

  const expandedMessages: T[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.parts) || !message.parts.some((part) => isPdfFilePart(part))) {
      expandedMessages.push(message);
      continue;
    }

    const nextParts: any[] = [];
    for (const part of message.parts) {
      if (!isPdfFilePart(part)) {
        nextParts.push(part);
        continue;
      }

      const originalName = String(part.filename ?? part.name ?? 'document.pdf');
      const remainingPages = maxTotalPages - totalPages;
      if (remainingPages <= 0) {
        nextParts.push({
          type: 'text',
          text: `[PDF « ${originalName} » ignoré : limite de ${maxTotalPages} pages converties atteinte.]`,
        });
        continue;
      }

      try {
        const images = await pdfUrlToImageParts(part.url, originalName, {
          maxPages: Math.min(maxPagesPerPdf, remainingPages),
          dpi,
          command,
        });
        convertedPdfs += 1;
        const imageCount = images.filter((part) => part.type === 'file').length;
        totalPages += Math.max(imageCount, 1);
        if (imageCount > 0) {
          nextParts.push({
            type: 'text',
            text: `[PDF « ${originalName} » : ${imageCount} page(s) converties en images.]`,
          });
        }
        nextParts.push(...images);
      } catch (error) {
        if (options.fallbackToOriginal) {
          nextParts.push({
            ...part,
            filename: part.filename ?? part.name,
          });
          continue;
        }
        throw error;
      }
    }
    expandedMessages.push({ ...message, parts: nextParts });
  }

  return { messages: expandedMessages, convertedPdfs, totalPages };
}
