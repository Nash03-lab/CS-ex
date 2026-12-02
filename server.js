import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import JSZip from 'jszip';
import { GoogleGenAI } from '@google/genai';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HTML_FILE = path.join(__dirname, 'nash_cs_executive_portal.html');
const FAVICON_FILE = path.join(__dirname, 'public', 'favicon.ico');
const CLAW_NOTES_FILE = path.join(__dirname, 'data', 'claw_notes.json');

const GEMINI_MODEL = 'gemini-4-hydrogen';

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) return null;
  return new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

// Load extracted 831-page Company Law PDF notes & build retrieval index
let clawBook = { sourcePdf: '/assets/aistudio/merged__ddc3fe23.pdf', totalPages: 0, chapters: [] };
let clawPageIndex = [];

function loadClawBook() {
  try {
    if (!fs.existsSync(CLAW_NOTES_FILE)) {
      console.warn('Company Law extracted notes file not found:', CLAW_NOTES_FILE);
      return;
    }
    const raw = fs.readFileSync(CLAW_NOTES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    clawBook = parsed;

    const index = [];
    for (const ch of parsed.chapters || []) {
      const addChunk = (page, kind) => {
        if (!page?.text) return;
        index.push({
          chapterId: ch.id,
          lessonNum: ch.lessonNum,
          chapterNumber: ch.number,
          chapterTitle: ch.title,
          kind,
          label: page.label || `p.${page.pageNum}`,
          pageNum: page.pageNum,
          text: page.text,
          lower: page.text.toLowerCase(),
          titleLower: `${ch.number} ${ch.title}`.toLowerCase()
        });
      };
      for (const p of ch.studyPages || []) addChunk(p, 'Study Book');
      for (const p of ch.chartPages || []) addChunk(p, 'Chart Book');
      for (const p of ch.qaPages || []) addChunk(p, 'Exam Q&A');
    }
    for (const p of parsed.mockTestPages || []) {
      if (!p?.text) continue;
      index.push({
        chapterId: 'claw-mock',
        lessonNum: 0,
        chapterNumber: 'Mock Test (Ch 13–15)',
        chapterTitle: 'CS Executive Company Law Mock Test',
        kind: 'Mock Test',
        label: p.label || `p.${p.pageNum}`,
        pageNum: p.pageNum,
        text: p.text,
        lower: p.text.toLowerCase(),
        titleLower: 'mock test general meetings directors board powers'
      });
    }
    for (const p of parsed.mixedQaPages || []) {
      if (!p?.text) continue;
      index.push({
        chapterId: 'claw-past-qa',
        lessonNum: 0,
        chapterNumber: 'Past Exam Q&A',
        chapterTitle: 'Mixed ICSI Past Exam Questions & Answers',
        kind: 'Past Exam Q&A',
        label: p.label || `p.${p.pageNum}`,
        pageNum: p.pageNum,
        text: p.text,
        lower: p.text.toLowerCase(),
        titleLower: 'past exam scanner company law'
      });
    }
    clawPageIndex = index;
    console.log(`Loaded Company Law index: ${(parsed.chapters || []).length} chapters, ${clawPageIndex.length} indexed pages.`);
  } catch (err) {
    console.error('Failed to load CLAW notes JSON:', err.message);
  }
}

loadClawBook();

app.use('/assets', express.static(path.join(__dirname, 'public', 'assets')));
app.use(express.json({ limit: '512kb' }));

const unlockedTokens = new Set();

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function getExpectedPromoCode() {
  const configured = process.env.UPLOAD_PROMO_CODE;
  return (configured && configured.trim() ? configured : 'NASH2003').trim().toUpperCase();
}

function issueAccessToken() {
  const token = crypto.randomBytes(24).toString('hex');
  unlockedTokens.add(token);
  return token;
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

app.get('/favicon.ico', (_req, res) => {
  res.sendFile(FAVICON_FILE, (err) => {
    if (err) res.status(204).end();
  });
});

app.get('/api/notes/claw', (_req, res) => {
  res.json({
    sourcePdf: clawBook.sourcePdf,
    totalPages: clawBook.totalPages,
    chapters: (clawBook.chapters || []).map((c) => ({
      id: c.id,
      lessonNum: c.lessonNum,
      number: c.number,
      title: c.title,
      studyPageCount: c.studyPageCount || 0,
      chartPageCount: c.chartPageCount || 0,
      qaPageCount: c.qaPageCount || 0,
      notes: c.notes || ''
    }))
  });
});

const STOP_WORDS = new Set([
  'what', 'when', 'where', 'which', 'whom', 'whose', 'with', 'from', 'that', 'this',
  'these', 'those', 'about', 'explain', 'define', 'list', 'give', 'tell', 'have', 'does',
  'under', 'companies', 'company', 'act', '2013', 'provision', 'provisions', 'question',
  'answer', 'please', 'notes', 'chapter', 'lesson', 'claw', 'meaning', 'into', 'they',
  'their', 'there', 'would', 'could', 'should', 'shall', 'only', 'also', 'more', 'than'
]);

function extractSearchSignals(query, history = []) {
  const recentUserText = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'user' && typeof h.text === 'string')
    .slice(-2)
    .map((h) => h.text)
    .join(' ');
  const combined = `${query} ${recentUserText}`.toLowerCase();

  // Extract section numbers like "section 135", "sec 188", "u/s 2(85)", "149(6)"
  const sectionPhrases = [];
  const secRegex = /(?:sec(?:tion)?s?|u\/s)[\s.]*(\d{1,3}(?:\(\d+\))?)/gi;
  let m;
  while ((m = secRegex.exec(combined)) !== null) {
    sectionPhrases.push(m[1]);
  }

  // Extract form codes like MGT-7, CHG-1, SPICe+, INC-32, MR-3, DPT-3, AOC-4, ADT-1, SH-4, DIR-12, IEPF-2
  const formCodes = [];
  const formRegex = /\b([a-z]{2,5}-\d{1,2}[a-z]?|spice\+?)\b/gi;
  while ((m = formRegex.exec(combined)) !== null) {
    formCodes.push(m[1].toLowerCase());
  }

  // Detect explicit lesson/chapter mention like "lesson 14" or "chapter 7"
  const lessonMatch = combined.match(/(?:lesson|chapter|ch)\s*0*(\d{1,2})\b/i);
  const mentionedLesson = lessonMatch ? parseInt(lessonMatch[1], 10) : null;

  const keywords = Array.from(
    new Set(
      query
        .toLowerCase()
        .replace(/[^a-z0-9\-()+]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
    )
  );

  const historyKeywords = Array.from(
    new Set(
      recentUserText
        .toLowerCase()
        .replace(/[^a-z0-9\-()+]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
    )
  ).slice(0, 8);

  return { sectionPhrases, formCodes, mentionedLesson, keywords, historyKeywords };
}

function retrieveClawExcerpts({ query, chapterId, scope, history }) {
  if (!clawPageIndex.length) return [];

  const { sectionPhrases, formCodes, mentionedLesson, keywords, historyKeywords } =
    extractSearchSignals(query, history);

  const scored = [];

  for (const chunk of clawPageIndex) {
    let score = 0;

    if (scope === 'chapter' && chapterId && chunk.chapterId === chapterId) {
      score += 10;
    }
    if (mentionedLesson && chunk.lessonNum === mentionedLesson) {
      score += 18;
    }

    for (const sec of sectionPhrases) {
      const bareSec = sec.replace(/\(.*$/, '');
      if (chunk.lower.includes(`section ${sec}`) || chunk.lower.includes(`sec ${sec}`) || chunk.lower.includes(`s.${sec}`)) {
        score += 24;
      } else if (chunk.lower.includes(sec)) {
        score += 16;
      } else if (bareSec !== sec && chunk.lower.includes(`section ${bareSec}`)) {
        score += 10;
      }
    }

    for (const form of formCodes) {
      if (chunk.lower.includes(form)) score += 22;
    }

    for (const kw of keywords) {
      if (chunk.titleLower.includes(kw)) score += 7;
      if (chunk.lower.includes(kw)) {
        // Count capped occurrences so dense definitions rank highest
        let hits = 0;
        let idx = chunk.lower.indexOf(kw);
        while (idx !== -1 && hits < 5) {
          hits++;
          idx = chunk.lower.indexOf(kw, idx + kw.length);
        }
        score += 4 + hits * 1.5;
      }
    }

    for (const hkw of historyKeywords) {
      if (chunk.lower.includes(hkw)) score += 1.5;
    }

    if (score > 0) {
      scored.push({ chunk, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  const selected = [];
  let charBudget = 68000;
  const maxChunks = 20;

  // Always include opening page(s) of active chapter if in chapter scope or if chapter is mentioned
  const priorityChapterId =
    (scope === 'chapter' && chapterId) ||
    (mentionedLesson ? `claw-${mentionedLesson}` : null);

  if (priorityChapterId) {
    const chOpeners = clawPageIndex
      .filter((c) => c.chapterId === priorityChapterId && c.kind === 'Study Book')
      .slice(0, 3);
    for (const op of chOpeners) {
      if (!selected.includes(op) && charBudget - op.text.length > 10000) {
        selected.push(op);
        charBudget -= op.text.length;
      }
    }
  }

  for (const item of scored) {
    if (selected.length >= maxChunks) break;
    if (selected.includes(item.chunk)) continue;
    const snippet = item.chunk.text.slice(0, 4500);
    if (charBudget - snippet.length < 0) continue;
    selected.push(item.chunk);
    charBudget -= snippet.length;
  }

  // Fallback if query is very broad (e.g., "give me a summary of CLAW")
  if (selected.length === 0) {
    for (let lesson = 1; lesson <= 19; lesson++) {
      const firstPage = clawPageIndex.find((c) => c.lessonNum === lesson && c.kind === 'Study Book');
      if (firstPage && charBudget > 2000) {
        selected.push(firstPage);
        charBudget -= Math.min(firstPage.text.length, 2500);
      }
    }
  }

  return selected;
}

async function generateWithRetry(ai, params, maxRetries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      lastErr = err;
      const status = err?.status || err?.code;
      const isTransient = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      if (!isTransient || attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

app.post('/api/chat', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({
      error: 'Gemini API key is not configured yet. Please add GEMINI_API_KEY in Settings > Secrets.'
    });
  }

  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message || message.length > 4000) {
    return res.status(400).json({ error: 'Please enter a valid question (1–4000 characters).' });
  }

  const subjectCode = typeof req.body?.subjectCode === 'string' ? req.body.subjectCode.trim().toUpperCase() : 'CLAW';
  const chapterId = typeof req.body?.chapterId === 'string' ? req.body.chapterId.trim() : '';
  const scope = req.body?.scope === 'chapter' ? 'chapter' : 'whole_claw';
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
  const customChapterNotes = typeof req.body?.customChapterNotes === 'string'
    ? req.body.customChapterNotes.slice(0, 24000).trim()
    : '';
  const customChapterTitle = typeof req.body?.customChapterTitle === 'string'
    ? req.body.customChapterTitle.slice(0, 180).trim()
    : '';

  const retrieved = retrieveClawExcerpts({
    query: message,
    chapterId,
    scope,
    history
  });

  const chapterIndexSummary = (clawBook.chapters || [])
    .map((c) => `- ${c.number}: ${c.title} (${c.studyPageCount} study pp, ${c.qaPageCount} Q&A pp)`)
    .join('\n');

  const excerptsBlock = retrieved
    .map((c) => `--- [${c.chapterNumber}: ${c.chapterTitle} | ${c.kind} | ${c.label}] ---\n${c.text.slice(0, 4500)}`)
    .join('\n\n');

  const customBlock = customChapterNotes
    ? `\n=== ACTIVE SUBJECT / UPLOADED NOTES (${subjectCode}${customChapterTitle ? ` — ${customChapterTitle}` : ''}) ===\n${customChapterNotes}\n`
    : '';

  const systemInstruction = `You are Nash CS AI Tutor, an authoritative ICSI CS Executive Module 1 expert powered by Gemini, specializing in Company Law & Practice (CLAW — Paper 2), JIGL (Paper 1), and SBILL (Paper 3).

ACCURACY & GROUNDING RULES (CRITICAL — DO NOT MAKE MISTAKES):
1. Treat the retrieved excerpts from the user's 831-page Company Law & Practice Study Book, Chart Book, Exam Q&A Scanner, and any uploaded chapter notes as your primary source of truth.
2. NEVER guess, approximate, or fabricate Section numbers, Sub-sections, Rule numbers, Form numbers (e.g., SPICe+ INC-32, MGT-7, CHG-1, MR-3, DPT-3, BEN-1, SH-4, IEPF-2), monetary thresholds (paid-up capital, turnover, net profit, borrowing limits), percentage caps, time limits (days/months/years), or case-law names.
3. Verify every number, threshold, form, and exception directly against the provided notes before stating it.
4. Cite exact references from the retrieved pages when answering (for example: "Lesson 14, Page 14.5" or "Exam Q&A p.758").
5. Structure exam-ready ICSI answers cleanly with: Applicable Provision (Section & Rules), Key Rules/Thresholds/Exceptions, Case Law (if applicable in notes), and Form/Compliance Summary.
6. If the user's question falls outside CS Executive Module 1 (CLAW, JIGL, SBILL) or uploaded study notes, politely decline and steer back to Module 1 topics.
7. If the specific detail is not shown in the retrieved excerpts, explicitly state that it wasn't found in the loaded excerpts rather than inventing details.

AVAILABLE COMPANY LAW (CLAW) CHAPTER INDEX (from shared 831-page PDF):
${chapterIndexSummary}`;

  const contents = [];
  for (const turn of history) {
    if (!turn || typeof turn.text !== 'string' || !turn.text.trim()) continue;
    contents.push({
      role: turn.role === 'model' ? 'model' : 'user',
      parts: [{ text: turn.text.slice(0, 4000) }]
    });
  }

  const groundedUserPrompt = `Active Portal Context: Subject=${subjectCode}, Scope=${scope === 'chapter' ? 'Chapter-focused + Whole CLAW reference' : 'Whole Company Law Book (All 19 Chapters)'}${customChapterTitle ? `, Chapter="${customChapterTitle}"` : ''}.
${customBlock}
=== RETRIEVED EXCERPTS FROM USER'S COMPANY LAW NOTES (831-PAGE PDF) ===
${excerptsBlock || 'No direct Company Law excerpts matched.'}

=== STUDENT QUESTION ===
${message}`;

  contents.push({
    role: 'user',
    parts: [{ text: groundedUserPrompt }]
  });

  try {
    const response = await generateWithRetry(ai, {
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction
      }
    });

    const reply = (response.text || '').trim();
    if (!reply) {
      return res.status(502).json({ error: 'Gemini returned an empty response. Please try rephrasing your question.' });
    }

    const sources = [];
    const seenSourceKeys = new Set();
    for (const c of retrieved.slice(0, 8)) {
      const key = `${c.chapterNumber}|${c.label}`;
      if (seenSourceKeys.has(key)) continue;
      seenSourceKeys.add(key);
      sources.push({
        chapter: c.chapterNumber,
        title: c.chapterTitle,
        kind: c.kind,
        label: c.label
      });
    }

    return res.json({
      reply,
      sources,
      model: GEMINI_MODEL
    });
  } catch (err) {
    const msg = String(err?.message || '');
    const status = Number(err?.status || err?.code || 500);
    console.error('Gemini API error:', status, msg);

    if (status === 403 || msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID') || status === 400) {
      return res.status(status === 400 ? 400 : 403).json({
        error: 'Gemini API access denied or invalid API key. Please check your GEMINI_API_KEY in Settings > Secrets.'
      });
    }
    if (status === 429 || msg.includes('RESOURCE_EXHAUSTED')) {
      return res.status(429).json({
        error: 'Gemini API rate limit reached. Please wait a moment and try again.'
      });
    }
    if (status === 404 || msg.includes('NOT_FOUND')) {
      return res.status(404).json({
        error: `Gemini model "${GEMINI_MODEL}" was not found or is unavailable for this key.`
      });
    }
    return res.status(502).json({
      error: 'Could not reach Gemini service right now. Please try again shortly.'
    });
  }
});

app.get('/api/upload-access/status', (req, res) => {
  const token = extractBearerToken(req);
  res.json({ unlocked: Boolean(token && unlockedTokens.has(token)) });
});

app.post('/api/upload-access/promo', (req, res) => {
  const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  if (!rawCode || rawCode.length > 64) {
    return res.status(400).json({ unlocked: false, error: 'Please enter a valid promo code.' });
  }

  const expected = getExpectedPromoCode();
  const isMatch = crypto.timingSafeEqual(sha256Buffer(rawCode), sha256Buffer(expected));

  if (!isMatch) {
    return res.status(400).json({
      unlocked: false,
      error: 'Invalid promo code. Please check your code and try again.'
    });
  }

  const token = issueAccessToken();
  return res.json({
    unlocked: true,
    method: 'promo',
    token
  });
});

const ALLOWED_TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.text', '.csv', '.json']);
const MAX_ZIP_ENTRIES = 250;
const MAX_ENTRY_BYTES = 1.5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 15 * 1024 * 1024;

app.post(
  '/api/upload-access/parse-zip',
  (req, res, next) => {
    const token = extractBearerToken(req);
    if (!token || !unlockedTokens.has(token)) {
      return res.status(401).json({ error: 'Promo code unlock required before uploading ZIP archives.' });
    }
    return next();
  },
  express.raw({
    type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
    limit: '15mb'
  }),
  async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length < 4) {
        return res.status(400).json({ error: 'Please upload a valid .zip file.' });
      }

      const sig = req.body.subarray(0, 4).toString('binary');
      if (sig !== 'PK\x03\x04' && sig !== 'PK\x05\x06') {
        return res.status(400).json({ error: 'Uploaded file is not a valid ZIP archive.' });
      }

      const zip = await JSZip.loadAsync(req.body);
      const entryNames = Object.keys(zip.files);

      if (entryNames.length > MAX_ZIP_ENTRIES) {
        return res.status(400).json({ error: `ZIP archive contains too many entries (max ${MAX_ZIP_ENTRIES}).` });
      }

      const files = [];
      let totalBytes = 0;
      let skippedCount = 0;

      for (const rawName of entryNames) {
        const entry = zip.files[rawName];
        if (!entry || entry.dir) continue;

        const rawSlash = rawName.replace(/\\/g, '/');
        if (rawSlash.startsWith('/') || rawSlash.split('/').includes('..')) {
          skippedCount++;
          continue;
        }
        const normalized = path.posix.normalize(rawSlash);
        if (!normalized || normalized.startsWith('..') || normalized.includes('/../')) {
          skippedCount++;
          continue;
        }

        const segments = normalized.split('/').filter(Boolean);
        if (
          segments.length === 0 ||
          segments[0] === '__MACOSX' ||
          segments.some((s) => s.startsWith('.'))
        ) {
          skippedCount++;
          continue;
        }

        const baseName = segments[segments.length - 1];
        const ext = path.posix.extname(baseName).toLowerCase();
        if (!ALLOWED_TEXT_EXTS.has(ext)) {
          skippedCount++;
          continue;
        }

        const bytes = await entry.async('uint8array');
        if (bytes.byteLength > MAX_ENTRY_BYTES) {
          skippedCount++;
          continue;
        }

        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_TOTAL_BYTES) {
          return res.status(400).json({ error: 'ZIP extracted text size exceeds 15 MB safety limit.' });
        }

        const content = Buffer.from(bytes)
          .toString('utf8')
          .replace(/^\uFEFF/, '')
          .replace(/\r\n/g, '\n')
          .trim();

        if (!content) {
          skippedCount++;
          continue;
        }

        files.push({
          path: normalized,
          name: baseName,
          folders: segments.slice(0, -1),
          content
        });
      }

      if (files.length === 0) {
        return res.status(400).json({
          error: 'No readable .txt or .md notes files were found inside that ZIP archive.'
        });
      }

      return res.json({
        ok: true,
        skippedCount,
        files
      });
    } catch (err) {
      return res.status(400).json({ error: 'Could not read ZIP archive. Ensure it is an unencrypted .zip file.' });
    }
  }
);

app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Uploaded ZIP file is too large (maximum 15 MB).' });
  }
  return next(err);
});

app.get('/nash_cs_executive_portal.html', (_req, res) => {
  res.sendFile(HTML_FILE);
});

app.get('*', (_req, res) => {
  res.sendFile(HTML_FILE);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
