const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const dotenv = require('dotenv');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Groq = require('groq-sdk');
const { PDFParse } = require('pdf-parse');

dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config();

// ─────────────────────────────────────────────────────────────
//  Groq Models Configuration & Dynamic Health Discovery
// ─────────────────────────────────────────────────────────────
const DEFAULT_GROQ_MODELS = [
  'llama-3.1-8b-instant',
  'llama-3.3-70b-versatile',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b'
];

let activeGroqModels = [...DEFAULT_GROQ_MODELS];

async function refreshGroqModels(apiKey) {
  if (!apiKey) return;
  try {
    const groqClient = new Groq({ apiKey });
    const list = await groqClient.models.list();
    const available = new Set(list.data.map(m => m.id));

    // Keep prioritized order of available models
    const matched = DEFAULT_GROQ_MODELS.filter(m => available.has(m));
    if (matched.length > 0) {
      activeGroqModels = matched;
      console.log(`[Groq] Validated active models: ${activeGroqModels.join(', ')}`);
    } else {
      // Fallback: pick any chat models available
      const chatModels = list.data
        .map(m => m.id)
        .filter(id => !id.includes('whisper') && !id.includes('guard'));
      if (chatModels.length > 0) {
        activeGroqModels = chatModels.slice(0, 3);
        console.log(`[Groq] Fallback detected models: ${activeGroqModels.join(', ')}`);
      }
    }
  } catch (err) {
    console.warn(`[Groq] Dynamic model discovery notice: ${err.message}. Using default list.`);
  }
}

// Initial discovery
refreshGroqModels(process.env.GROQ_API_KEY);

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const PORT = process.env.PORT || 5000;
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ─────────────────────────────────────────────────────────────
//  ID generators
// ─────────────────────────────────────────────────────────────
const uid = (prefix = 'id') => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const hashText = t => crypto.createHash('sha1').update(t.trim().toLowerCase()).digest('hex').slice(0, 12);

// ─────────────────────────────────────────────────────────────
//  Global candidate context (per-deployment default)
// ─────────────────────────────────────────────────────────────
const candidateContext = {
  resume: "Senior Full Stack Software Engineer with 5+ years in React, Node.js, TypeScript, PostgreSQL, Distributed Systems, WebSockets, PySpark, Databricks, and AI integrations.",
  targetRole: "Senior Data / Full Stack Engineer",
  jobDescription: "Build low-latency real-time applications, large-scale data pipelines with PySpark and Databricks, scale Node.js services, design clean UIs, work with LLM APIs.",
  projects: "1. Real-time Audio Analytics Platform: WebSockets, Node.js pipelines, React dashboard.\n2. Data Lakehouse Architecture: PySpark, Delta Lake, Databricks, Redshift, Athena for 10TB+ daily telemetry.",
  guardrails: "Use only verified candidate facts. For missing experience, give industry best-practice answer and note candidate familiarity. Never invent metrics, employers, or results.",
  language: "English",
  preferredLanguage: "Python",
  resumeFileName: null,
  resumeExtractedAt: null,
  skills: ['React', 'Node.js', 'TypeScript', 'PostgreSQL', 'PySpark', 'Databricks', 'Delta Lake', 'WebSockets'],
  pdfKnowledge: {
    fileName: null,
    fileSize: 0,
    uploadedAt: null,
    text: '',
    qaPairs: []
  }
};

// ─────────────────────────────────────────────────────────────
//  Skill PDF Question & Answer Knowledge Base Engine
// ─────────────────────────────────────────────────────────────

function parsePdfQaPairs(text) {
  if (!text || typeof text !== 'string') return [];
  const clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const pairs = [];

  // Pattern 1: Explicit Q & A / Question & Answer (newline or inline)
  const qaRegex = /(?:^|\s+)(?:Q(?:uestion)?\s*(?:\d+)?[:.\-–]\s*)([\s\S]+?)(?=(?:\s+A(?:nswer)?\s*(?:\d+)?[:.\-–]\s*))(?:\s+A(?:nswer)?\s*(?:\d+)?[:.\-–]\s*)([\s\S]+?)(?=(?:\s+Q(?:uestion)?\s*(?:\d+)?[:.\-–])|$)/gi;
  let match;
  while ((match = qaRegex.exec(clean)) !== null) {
    const q = match[1].trim().replace(/^[:.\-–\s]+/, '');
    const a = match[2].trim().replace(/^[:.\-–\s]+/, '');
    if (q.length > 5 && a.length > 8) {
      pairs.push({
        id: 'qa-' + (pairs.length + 1),
        question: q,
        answer: a
      });
    }
  }

  // Pattern 2: Numbered questions ending with question mark: e.g. 1. What is X? \n Answer text...
  if (pairs.length === 0) {
    const numQRegex = /(?:^|\n)\s*(?:\d+[\.\)]\s+)(.+?\?)\s*\n+([\s\S]+?)(?=(?:\n\s*\d+[\.\)]\s+.+?\?)|$)/gi;
    while ((match = numQRegex.exec(clean)) !== null) {
      const q = match[1].trim();
      let a = match[2].trim().replace(/^(?:Answer|A)[:.\-–\s]*/i, '');
      if (q.length > 5 && a.length > 8) {
        pairs.push({
          id: 'qa-' + (pairs.length + 1),
          question: q,
          answer: a
        });
      }
    }
  }

  // Pattern 3: Heading questions or bold questions ending with ? followed by text
  if (pairs.length === 0) {
    const headingQRegex = /(?:^|\n)\s*(?:#{1,4}\s+|\*\*)?([A-Z0-9][^\n\r]+?\?)(?:\*\*)?\s*\n+([\s\S]+?)(?=(?:\n\s*(?:#{1,4}\s+|\*\*)?[A-Z0-9][^\n\r]+?\?)|$)/gi;
    while ((match = headingQRegex.exec(clean)) !== null) {
      const q = match[1].trim();
      let a = match[2].trim().replace(/^(?:Answer|A)[:.\-–\s]*/i, '');
      if (q.length > 8 && a.length > 8) {
        pairs.push({
          id: 'qa-' + (pairs.length + 1),
          question: q,
          answer: a
        });
      }
    }
  }

  // Pattern 4: Fallback to structured paragraphs if strict Q&A delimiters were not found
  if (pairs.length === 0) {
    const paragraphs = clean.split(/\n\s*\n+/).map(p => p.trim()).filter(p => p.length > 25);
    paragraphs.forEach((p, idx) => {
      const lines = p.split('\n');
      const firstLine = lines[0].trim();
      const rest = lines.slice(1).join('\n').trim() || p;
      pairs.push({
        id: 'chunk-' + (idx + 1),
        question: firstLine.length < 120 ? firstLine : firstLine.slice(0, 100) + '...',
        answer: rest
      });
    });
  }

  return pairs;
}

// Stop words for fuzzy question comparison
const QA_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'what', 'how', 'do', 'does',
  'did', 'can', 'could', 'would', 'should', 'will', 'tell', 'me', 'explain',
  'about', 'in', 'on', 'at', 'to', 'for', 'with', 'of', 'and', 'or', 'by',
  'from', 'we', 'you', 'your', 'i', 'my', 'please', 'give', 'describe', 'write',
  'using', 'code', 'solution', 'difference', 'between'
]);

function stemWord(word) {
  let w = word.toLowerCase();
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ies') && w.length > 5) return w.slice(0, -3) + 'y';
  if (w.endsWith('es') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  return w;
}

function tokenizeQa(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !QA_STOP_WORDS.has(w))
    .map(stemWord);
}

// Search candidate's PDF knowledge base for matching interview question
// Precision matching: Requires genuine question similarity to prevent unrelated questions from matching
function findBestQaMatch(question, qaPairs = [], fullText = '') {
  if (!Array.isArray(qaPairs) || qaPairs.length === 0) return null;
  const qTokens = tokenizeQa(question);
  if (qTokens.length === 0) return null;

  const qTokenSet = new Set(qTokens);
  let best = null;
  let bestScore = 0;

  for (const pair of qaPairs) {
    const pairQTokens = tokenizeQa(pair.question);
    if (pairQTokens.length === 0) continue;

    // Strict exact token match between interview question and PDF question
    let matches = 0;
    for (const pt of pairQTokens) {
      if (qTokenSet.has(pt)) {
        matches++;
      }
    }

    if (matches === 0) continue;

    // Jaccard similarity between question token sets
    const totalUnique = new Set([...qTokens, ...pairQTokens]).size;
    const jaccard = totalUnique > 0 ? (matches / totalUnique) : 0;
    const overlapWithTarget = matches / pairQTokens.length;

    // Both metrics must show strong relevance:
    const score = (jaccard * 0.6) + (overlapWithTarget * 0.4);

    if (score > bestScore) {
      bestScore = score;
      best = { ...pair, score, matches, totalTarget: pairQTokens.length };
    }
  }

  // High confidence threshold: requires genuine subject relevance
  // At least 38% match score AND at least 2 key subject matches (or 1 if the PDF question was short)
  if (best && bestScore >= 0.38 && (best.matches >= 2 || best.totalTarget <= 2)) {
    return { match: best, score: bestScore, isOutOfPdf: false };
  }

  return { match: null, score: bestScore, isOutOfPdf: true };
}

// ─────────────────────────────────────────────────────────────
//  Résumé Parser & Detail Extractor Engine
// ─────────────────────────────────────────────────────────────
const RESUME_TECH_CATALOG = [
  'Python', 'JavaScript', 'TypeScript', 'Java', 'C++', 'C#', 'Go', 'Golang', 'Rust', 'SQL',
  'PySpark', 'Databricks', 'Delta Lake', 'React', 'Node.js', 'Next.js', 'Vue', 'Angular',
  'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Kafka', 'Docker', 'Kubernetes', 'AWS', 'GCP',
  'Azure', 'Redshift', 'Snowflake', 'BigQuery', 'Airflow', 'Elasticsearch', 'GraphQL', 'REST',
  'Git', 'CI/CD', 'Linux', 'Microservices', 'Distributed Systems', 'WebSockets', 'Tailwind',
  'Spring Boot', 'Django', 'FastAPI', 'Express', 'Pandas', 'NumPy', 'TensorFlow', 'PyTorch'
];

function extractResumeDetails(text) {
  if (!text || typeof text !== 'string') return {};
  const clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);

  // 1. Detect Role
  const roleRegex = /(senior|lead|principal|staff)?\s*(software engineer|full\s*stack|backend|frontend|data engineer|devops|cloud architect|solutions architect|web developer|data scientist)/i;
  let targetRole = '';
  for (let i = 0; i < Math.min(15, lines.length); i++) {
    const m = lines[i].match(roleRegex);
    if (m) {
      targetRole = lines[i].slice(0, 60);
      break;
    }
  }

  // 2. Detect Skills
  const lowerText = clean.toLowerCase();
  const foundSkills = RESUME_TECH_CATALOG.filter(skill => {
    const re = new RegExp('\\b' + skill.toLowerCase().replace('+', '\\+') + '\\b', 'i');
    return re.test(lowerText);
  });

  // 3. Extract Summary
  let summary = '';
  const summaryHeaderIdx = lines.findIndex(l => /^(professional\s+summary|summary|profile|about\s+me)\b/i.test(l));
  if (summaryHeaderIdx !== -1 && lines[summaryHeaderIdx + 1]) {
    summary = lines.slice(summaryHeaderIdx + 1, summaryHeaderIdx + 5).join(' ');
  } else {
    summary = lines.slice(0, 4).join(' ');
  }

  // 4. Extract Projects / Experience
  let projects = '';
  const projHeaderIdx = lines.findIndex(l => /^(projects|key\s+projects|experience|work\s+experience)\b/i.test(l));
  if (projHeaderIdx !== -1) {
    projects = lines.slice(projHeaderIdx + 1, projHeaderIdx + 10).join('\n');
  } else {
    // Find bullet lines with bullet points
    const bulletLines = lines.filter(l => /^[-•*]\s+/.test(l));
    if (bulletLines.length > 0) {
      projects = bulletLines.slice(0, 6).join('\n');
    }
  }

  return {
    targetRole: targetRole || 'Senior Software Engineer',
    skills: foundSkills,
    summary: summary.slice(0, 500),
    projects: projects.slice(0, 600)
  };
}

// Extract potential technical vocabulary from text to boost Deepgram
function extractVocabularyFromText(text) {
  if (!text) return [];
  const found = new Set();
  const words = text.match(/\b[A-Za-z0-9_]{3,30}\b/g) || [];
  for (const w of words) {
    if (/^[A-Z][A-Za-z0-9]+/.test(w) || /^[a-z]+[A-Z]/.test(w) || w.includes('_')) {
      if (!QA_STOP_WORDS.has(w.toLowerCase())) {
        found.add(w);
      }
    }
  }
  return Array.from(found).slice(0, 100);
}

// ─────────────────────────────────────────────────────────────
//  Technical Vocabulary & Deepgram Keyterm Prompting
// ─────────────────────────────────────────────────────────────
const DEFAULT_TECH_VOCABULARY = [
  'PySpark', 'SparkSession', 'DataFrame', 'Delta Lake', 'Delta Log', 'ACID',
  'salting', 'partitionBy', 'repartition', 'coalesce', 'broadcast join',
  'sort-merge join', 'hash join', 'shuffle', 'data skew', 'Spark UI',
  'executor', 'Databricks', 'Counter', 'in-place', 'concurrency',
  'snapshot isolation', 'time-travel', 'schema enforcement', 'GC pauses',
  'OOM', 'out-of-memory', 'DAG', 'stage', 'task metrics', 'spill to disk',
  'small files', 'cluster resources', 'PostgreSQL', 'TypeScript', 'React',
  'Node.js', 'WebSockets', 'Redis', 'Kafka', 'Docker', 'Kubernetes'
];
const technicalVocabulary = new Set(DEFAULT_TECH_VOCABULARY);

function getTechnicalVocabularyList() {
  return Array.from(technicalVocabulary);
}

// Clean immediate duplicate words ('highly highly') and duplicate phrases (up to 12 words)
function cleanTranscriptDuplicates(text) {
  if (!text) return '';
  let words = text.trim().split(/\s+/);
  if (words.length <= 1) return text.trim();

  let changed = true;
  while (changed) {
    changed = false;
    const maxLen = Math.min(12, Math.floor(words.length / 2));
    for (let len = maxLen; len >= 1; len--) {
      for (let i = 0; i <= words.length - 2 * len; i++) {
        let match = true;
        for (let j = 0; j < len; j++) {
          if (words[i + j].toLowerCase().replace(/[.,!?;:]/g, '') !== words[i + len + j].toLowerCase().replace(/[.,!?;:]/g, '')) {
            match = false;
            break;
          }
        }
        if (match) {
          words.splice(i + len, len);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return words.join(' ');
}

// Seamlessly merge incoming transcript with existing buffer by detecting suffix/prefix word overlaps
function mergeWithOverlap(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const eWords = existing.trim().split(/\s+/);
  const iWords = incoming.trim().split(/\s+/);

  const maxOverlap = Math.min(eWords.length, iWords.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let match = true;
    for (let j = 0; j < k; j++) {
      if (eWords[eWords.length - k + j].toLowerCase().replace(/[.,!?;:]/g, '') !== iWords[j].toLowerCase().replace(/[.,!?;:]/g, '')) {
        match = false;
        break;
      }
    }
    if (match) {
      return eWords.concat(iWords.slice(k)).join(' ');
    }
  }
  return existing + ' ' + incoming;
}

// Critical words classification for word-level confidence checking
const NEGATION_WORDS = new Set(['not', 'never', 'no', 'without', 'neither', 'nor']);
const COMPARISON_WORDS = new Set(['difference', 'versus', 'vs', 'ascending', 'descending', 'in-place', 'recursive', 'iterative']);

function analyzeWordUncertainty(wordsArray, vocabSet) {
  if (!Array.isArray(wordsArray) || wordsArray.length === 0) {
    return { hasUncertainty: false, uncertainWords: [] };
  }

  const uncertainWords = [];
  for (const w of wordsArray) {
    const cleanWord = (w.word || '').trim().toLowerCase();
    const conf = typeof w.confidence === 'number' ? w.confidence : 1.0;

    const isNegation = NEGATION_WORDS.has(cleanWord);
    const isComparison = COMPARISON_WORDS.has(cleanWord);
    const isNumber = /^\d+$/.test(cleanWord);
    const isTech = Array.from(vocabSet).some(term => term.toLowerCase().includes(cleanWord) && cleanWord.length > 3);

    const isCritical = isNegation || isComparison || isNumber || isTech;

    // Flag low-confidence critical words (< 0.68)
    if (isCritical && conf < 0.68) {
      uncertainWords.push({
        word: w.punctuated_word || w.word,
        rawWord: cleanWord,
        confidence: Math.round(conf * 100),
        isCritical: true,
        type: isNegation ? 'negation' : isTech ? 'technical' : isNumber ? 'number' : 'comparison'
      });
    }
  }

  return {
    hasUncertainty: uncertainWords.length > 0,
    uncertainWords
  };
}

// ─────────────────────────────────────────────────────────────
//  Session store: sessionId → ConversationSession
// ─────────────────────────────────────────────────────────────
/*
  ConversationSession {
    laptopWs: WebSocket | null
    mobileWss: Set<WebSocket>
    messages: ChatMessage[]          ← append-only
    activeReqId: string | null       ← current generation request
    activeAbort: AbortController | null
    transcriptAccumulator: TranscriptAccumulator
    seenTranscriptHashes: Set<string>
    pendingQuestionHash: string | null
  }

  ChatMessage {
    id: string
    role: 'question' | 'answer'
    text: string
    status: 'pending'|'streaming'|'complete'|'interrupted'|'error'
    parentId: string | null          ← for answers: linked question id
    reqId: string | null             ← generation request
    ttft: number
    totalTime: number
    createdAt: number
  }
*/
const sessions = new Map();

function getOrCreateSession(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      laptopWs: null,
      mobileWss: new Set(),
      messages: [],
      activeReqId: null,
      activeAbort: null,
      transcriptAccumulator: new TranscriptAccumulator(sessionId),
      pendingQuestionHash: null,
      initialWebmHeader: null,
      activeCodingLanguage: null,
      deepgramActive: false,
      lastDeepgramTimestamp: 0,
      lastFinalTranscript: null,
    });
  }
  return sessions.get(sessionId);
}

// ─────────────────────────────────────────────────────────────
//  TranscriptAccumulator
//  Collects Deepgram fragments → commits complete questions
// ─────────────────────────────────────────────────────────────
//  Chatter & Background Audio Filtering / Question Detection
// ─────────────────────────────────────────────────────────────
const CHATTER_REGEX = /\b(thank you|thanks a lot|thanks|bye|goodbye|i'm not well|i am not well|i don't know|i don't have|i'm calling|i am calling|her phone|my phone|seven seven seven|let's see|hold on|wait a second|wait a minute|pardon me|excuse me|can you hear me|am i audible|testing|in two rev|heading)\b/i;

const PURE_NOISE_OR_FILLER = /^(uh+|um+|hmm+|mm+|okay+|yes+|no+|right|sure|alright|okay then|mhm+|yeah+|nope+|yep+|cool|nice|fine|sorry|hello|hi|bye|thanks|thank you|good|understood|heading)[\s.,!?]*$/i;

const QUESTION_INTENT_REGEX = /(^|\b)(what|why|how|where|when|which|who|whose|whom|can you|could you|would you|will you|should we|shall we|do you|did you|have you|are you|is it|is there|are there|does it|does this|will this|tell me|talk about|write|implement|explain|describe|compare|differentiate|discuss|optimize|solve|calculate|design|create|build|walk me through|show me|give me|rewrite|find|fix|debug|refactor)\b/i;

const TECH_TOPIC_REGEX = /\b(sql|query|database|table|index|join|spark|pyspark|databricks|delta lake|dataframe|react|redux|node|javascript|typescript|python|algorithm|complexity|array|list|hashmap|tree|graph|binary search|duplicate|duplicates|palindrome|reverse|recursion|memo|decorator|promise|async|await|event loop|microtask|closure|docker|kubernetes|aws|azure|kafka|rest api|graphql|dense_rank|partition|caching|redis|memcached|mongodb|postgres|postgresql|mysql|nosql|dynamodb|acid|transaction|transactions|deadlock|concurrency|multithreading|thread|threads|mutex|semaphore|queue|stack|heap|priority queue|trie|dynamic programming|sliding window|two pointers|dfs|bfs|big o|memory leak|garbage collection|gc|microservice|microservices|load balancer|reverse proxy|nginx|cdn|dns|oauth|jwt|auth|cors|websocket|websockets)\b/i;

// Problem setup / context opener detection
const SETUP_PREMISE_REGEX = /^(suppose|assume|given|consider|imagine|let\'s say|say we have|in a scenario|in a case|in our system|we have a|there is a|there are|our team has|we need to|in this problem|in your project)\b/i;

// Action or direct interrogative indicators inside question
const DIRECT_QUESTION_ACTION_REGEX = /\b(how (do|would|can|should|will|to)|what (is|are|would|happens|should)|why (is|do|would)|can you|could you|would you|write a|implement a|create a|design a|optimize|calculate)\b/i;

function isPremiseOnly(text) {
  const t = (text || '').trim();
  if (!t) return false;
  const startsWithSetup = SETUP_PREMISE_REGEX.test(t);
  const hasQuestionMark = t.endsWith('?') || t.includes('?');
  const hasDirectAction = DIRECT_QUESTION_ACTION_REGEX.test(t);
  return startsWithSetup && !hasQuestionMark && !hasDirectAction;
}

// Incomplete trailing phrases or unfinished thoughts
const INCOMPLETE_TRAILING = /\b(?:for|to|in|into|with|without|using|and|or|by|from|of|about|that|like|as|a|an|the|this|these|those|is|are|was|were|be|been|have|has|had|do|does|did|can|could|will|would|should|may|might|which|who|where|when|why|how|if|whether|because|since|while|so|but|such as|for example|between|either|neither|both|than|including|covering|during|highly|such|via|onto|upon|through|across|each|every|per|plus|role)\s*$/i;

const INCOMPLETE_PHRASES = /(?:write a|how to|how do|how would|how can|what is|what are|what does|why does|can you|could you|would you|is it|does it|will it|to find|to get|to check|to implement|to calculate|to optimize|in terms of|with respect to|based on|depending on|and what role|what role does|play during|that normally completes)\s*$/i;

// Leading continuation phrases that indicate a fragment attaching to an ongoing question
const ORPHANED_CONTINUATION_REGEX = /^(?:and\b|or\b|plus\b|also\b|along with\b|as well as\b|and what role\b|what role\b|play during\b|playing during\b|covering\b|data skew\b|partitions\b|shuffle\b|joins\b|memory spills\b|small files\b)/i;

function isIncomplete(text) {
  const t = (text || '').trim();
  if (!t) return true;
  // Ends with a comma (e.g. "partitions,")
  if (/,\s*$/.test(t)) return true;
  // Starts with an orphaned continuation clause or conjunction (e.g. "and what role...", "play during...")
  if (ORPHANED_CONTINUATION_REGEX.test(t)) return true;
  return INCOMPLETE_TRAILING.test(t) || INCOMPLETE_PHRASES.test(t);
}

function isCompleteDirectQuestion(text) {
  const t = (text || '').trim();
  if (!t) return false;
  if (isIncomplete(t)) return false;
  if (isPremiseOnly(t)) return false;
  if (t.endsWith('?') && t.split(/\s+/).length >= 4) return true;
  if (QUESTION_INTENT_REGEX.test(t) && t.split(/\s+/).length >= 5) return true;
  return false;
}

function isPureChatterOrNoise(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  if (PURE_NOISE_OR_FILLER.test(trimmed)) return true;
  if (CHATTER_REGEX.test(trimmed) && trimmed.split(/\s+/).length <= 4) return true;

  const hasQuestionIntent = trimmed.endsWith('?') || QUESTION_INTENT_REGEX.test(trimmed);
  const hasTechTopic = TECH_TOPIC_REGEX.test(trimmed);
  const hasSetup = SETUP_PREMISE_REGEX.test(trimmed);
  const hasFollowUp = /\b(it|that|this|instead|in-place|without|also|optimize|rewrite|what if|how about|more|detail|example|complexity|another|one more|how to|can we|could we)\b/i.test(trimmed);

  // If the speech has question intent, technical topic, problem premise, or follow-up keyword, it is a valid question!
  if (hasQuestionIntent || hasTechTopic || hasSetup || hasFollowUp) {
    return false;
  }

  // If 3 or more words and not matching pure filler noise, treat as valid interview speech
  if (trimmed.split(/\s+/).length >= 3) {
    return false;
  }

  return true;
}

function sanitizeQuestionText(text) {
  let cleaned = (text || '').trim();
  if (!cleaned) return '';

  // Phonetic corrections for common technical mishearings by STT
  cleaned = cleaned
    .replace(/\b(?:pis|pie\s*spark)\s+barcode\b/gi, 'PySpark code')
    .replace(/\b(?:pis|pie)\s*spark\b/gi, 'PySpark')
    .replace(/\bdelta\s+like\b/gi, 'Delta Lake')
    .replace(/\bacid\b/gi, 'ACID');

  // Clean leading conversational openings like "Okay,", "Alright,", "So,", "Can you hear me? Okay,"
  cleaned = cleaned.replace(/^(?:can you hear me\??|am i audible\??|testing 1 2 3\b|let\'s see\b|hello\b|hi\b|okay then\b|alright then\b|okay so\b|so\b|alright\b|okay\b)[\s,.-]+/i, '').trim();

  // Strip trailing polite / phone chatter from questions (preserve all preceding sentences)
  const trailingChatterMatch = cleaned.match(/^(.*[.?])\s+(?:thank you|thanks a lot|thanks|bye|goodbye|i'm calling|her phone|i don't know|in two rev|heading)[\s.,!?]*$/i);
  if (trailingChatterMatch && trailingChatterMatch[1].length >= 12) {
    cleaned = trailingChatterMatch[1].trim();
  }

  // Strip trailing noise punctuation or filler words like "Right.", "Let's", etc.
  cleaned = cleaned.replace(/\s+(?:let's|heading|right|ok|okay)[\s.,!?]*$/i, '').trim();

  return cleanTranscriptDuplicates(cleaned) || text.trim();
}

class TranscriptAccumulator {
  constructor(sessionId) {
    this.sessionId = sessionId;
    this.committed = '';      // stable committed text
    this.interim = '';        // current interim (not yet final)
    this.words = [];          // collected word objects with confidence scores
    this.settleTimer = null;
    this.speechStartTime = null; // tracks when speech for current question began
    this.lastTextChangeTime = null; // tracks when text last changed to avoid infinite interim reset
    this.SETTLE_MS = 1400;    // settle default after 1.4s of quiet
    this.WINDOW_MS = 2400;    // max 2.4s wait for incomplete sentences before committing
  }

  _getDynamicSettleMs(text) {
    const full = (this.committed ? this.committed + ' ' + (text || this.interim) : (text || this.interim)).trim();
    const wordCount = full.split(/\s+/).length;

    // For short questions (< 10 words, e.g. "How does this work?"), allow 1300ms so multi-part questions don't split prematurely
    if (full.endsWith('?') && isCompleteDirectQuestion(full)) {
      return wordCount < 10 ? 1300 : 850;
    }
    if (isPremiseOnly(full)) return 1800;
    if (isIncomplete(full)) return 1800;

    const session = sessions.get(this.sessionId);
    const isStreaming = session?.messages?.some(m => m.role === 'answer' && m.status === 'streaming');
    if (isStreaming) {
      // If interviewer asks an extra question or follow-up during streaming, settle promptly
      const hasQIntent = full.endsWith('?') || QUESTION_INTENT_REGEX.test(full) || TECH_TOPIC_REGEX.test(full) || /\b(it|that|instead|optimize|rewrite|what if|how about|also)\b/i.test(full);
      return hasQIntent ? 950 : 1300;
    }

    return this.SETTLE_MS;
  }

  isIncomplete(text) {
    return isIncomplete(text);
  }

  isPremiseOnly(text) {
    return isPremiseOnly(text);
  }

  isNoiseOnly(text) {
    return isPureChatterOrNoise(text);
  }

  addInterim(text) {
    const clean = (text || '').trim();
    if (!this.speechStartTime) this.speechStartTime = Date.now();

    // Only reschedule timer if text actually changed or settleTimer is not currently set
    if (clean && clean !== this.interim) {
      this.lastTextChangeTime = Date.now();
      this.interim = clean;
      this._scheduleSettle(this._getDynamicSettleMs(clean));
    } else if (!this.settleTimer) {
      this._scheduleSettle(this._getDynamicSettleMs(this.interim));
    }
  }

  addFinal(text, speechFinal, words = []) {
    const cleanChunk = (text || '').trim();
    if (!cleanChunk) return null;

    // Only skip isolated pure filler noises when buffer is empty
    if (!this.committed && PURE_NOISE_OR_FILLER.test(cleanChunk)) return null;

    if (!this.speechStartTime) this.speechStartTime = Date.now();
    this.lastTextChangeTime = Date.now();

    if (Array.isArray(words) && words.length > 0) {
      this.words.push(...words);
    }

    // Merge incoming chunk using overlap deduplication and clean word repetitions
    const merged = mergeWithOverlap(this.committed, cleanChunk);
    this.committed = cleanTranscriptDuplicates(merged);
    this.interim = '';

    const wordCount = this.committed.split(/\s+/).length;

    if (speechFinal) {
      // If trailing phrase is incomplete or premise setup, give a brief 1.8s formulation window
      if (this.isIncomplete(this.committed) || this.isPremiseOnly(this.committed)) {
        this._scheduleSettle(1800);
        return null;
      }

      // If short question (< 10 words), allow 1300ms so combined questions are captured together
      if (this.committed.endsWith('?') && isCompleteDirectQuestion(this.committed)) {
        this._scheduleSettle(wordCount < 10 ? 1300 : 850);
        return null;
      }

      // Allow settle so multi-part questions accumulate together without premature cutoff
      this._scheduleSettle(this._getDynamicSettleMs());
      return null;
    } else {
      this._scheduleSettle(this._getDynamicSettleMs());
    }
    return null;
  }

  consumeWords() {
    const w = [...this.words];
    this.words = [];
    return w;
  }

  forceCommit(overrideText) {
    this._clearSettle();
    if (overrideText) this.committed = overrideText;
    return this._commit();
  }

  _commit() {
    const full = (this.committed ? this.committed + ' ' + this.interim : this.interim).trim();
    this.committed = '';
    this.interim = '';
    this.speechStartTime = null;
    this.lastTextChangeTime = null;
    if (!full || this.isNoiseOnly(full)) return null;
    return full;
  }

  _scheduleSettle(ms) {
    this._clearSettle();
    this.settleTimer = setTimeout(() => {
      const full = (this.committed ? this.committed + ' ' + this.interim : this.interim).trim();

      // Only wait if speech literally just began (< 2.2s ago); never stall for 20 seconds!
      if (this.isIncomplete(full) || this.isPremiseOnly(full)) {
        const elapsed = this.speechStartTime ? Date.now() - this.speechStartTime : 0;
        if (elapsed < 2200) {
          this._scheduleSettle(750);
          return;
        }
      }

      const words = this.consumeWords();
      this.committed = '';
      this.interim = '';
      this.speechStartTime = null;
      this.lastTextChangeTime = null;

      if (full && !this.isNoiseOnly(full)) {
        const session = sessions.get(this.sessionId);
        if (session) commitQuestion(this.sessionId, full, session, words, full, false);
      }
    }, ms || this.SETTLE_MS);
  }

  _clearSettle() {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }
}


// ─────────────────────────────────────────────────────────────
//  Context builder — multi-turn conversation history & language continuity
// ─────────────────────────────────────────────────────────────
function buildContext(session, currentQuestion) {
  const messages = session.messages || [];

  // Retain the last 2 completed Q&A pairs for deep multi-turn continuity
  // without exhausting Groq's 8,000 TPM limit
  const completedPairs = [];
  const completedQuestions = messages.filter(m => m.role === 'question' && m.status === 'complete');
  const previousQuestions = completedQuestions.filter(q => q.text.trim().toLowerCase() !== currentQuestion.trim().toLowerCase());
  const recentQuestions = previousQuestions.slice(-2);

  for (const q of recentQuestions) {
    const a = messages.find(m => m.role === 'answer' && m.parentId === q.id && (m.status === 'complete' || m.status === 'interrupted') && m.text && m.text.trim().length > 30);
    if (a) {
      completedPairs.push({
        question: q.text.trim(),
        answer: a.text.trim()
      });
    }
  }

  // Detect explicit coding language from current question (e.g., "in Python", "using SQL", "in TypeScript")
  const explicitLangMatch = currentQuestion.match(/\b(?:in|using|with)\s+(python|sql|typescript|javascript|java|c\+\+|cpp|golang|go|rust|pyspark|c#|scala)\b/i);
  if (explicitLangMatch && explicitLangMatch[1]) {
    let matched = explicitLangMatch[1].toLowerCase();
    if (matched === 'cpp') matched = 'c++';
    if (matched === 'go') matched = 'golang';
    session.activeCodingLanguage = matched;
  } else if (!session.activeCodingLanguage && completedPairs.length > 0) {
    // Or detect from recent answer code blocks if not explicitly set
    for (let i = completedPairs.length - 1; i >= 0; i--) {
      const codeMatch = completedPairs[i].answer.match(/```(\w+)/);
      if (codeMatch && codeMatch[1]) {
        session.activeCodingLanguage = codeMatch[1].toLowerCase();
        break;
      }
    }
  }

  // Detect recent technical domain/topic from conversation history
  let parentTopic = null;
  if (completedPairs.length > 0) {
    for (let i = completedPairs.length - 1; i >= 0; i--) {
      const match = completedPairs[i].question.match(TECH_TOPIC_REGEX);
      if (match) {
        parentTopic = match[0].toUpperCase() + ' architecture & optimization';
        break;
      }
    }
  }

  // Build compact multi-turn chat messages for LLM context
  const conversationHistory = [];
  for (const item of completedPairs) {
    conversationHistory.push({
      role: 'user',
      content: `INTERVIEW QUESTION: "${item.question}"`
    });
    // Extract code block or compact text up to 350 chars to prevent token bloat
    const codeMatch = item.answer.match(/```[\s\S]*?```/);
    const compactAnswer = codeMatch
      ? codeMatch[0]
      : (item.answer.length > 350 ? item.answer.slice(0, 350) + '...' : item.answer);

    conversationHistory.push({
      role: 'assistant',
      content: compactAnswer
    });
  }

  const lastPair = completedPairs[completedPairs.length - 1] || null;

  // Search candidate's PDF knowledge base for matching question
  const pdfMatch = findBestQaMatch(
    currentQuestion,
    candidateContext.pdfKnowledge?.qaPairs,
    candidateContext.pdfKnowledge?.text
  );

  return {
    currentQuestion,
    isFollowUp: completedPairs.length > 0,
    parentQuestion: lastPair?.question || null,
    parentAnswer: lastPair?.answer || null,
    parentTopic,
    conversationHistory,
    activeCodingLanguage: session.activeCodingLanguage || null,
    candidate: candidateContext,
    matchedPdfQa: pdfMatch?.match || null,
    matchedPdfScore: pdfMatch?.score || 0,
    isOutOfPdf: !pdfMatch || !pdfMatch.match
  };
}

// ─────────────────────────────────────────────────────────────
//  System prompt — PDF Ground Truth & AI Guardrails Governor
// ─────────────────────────────────────────────────────────────
function buildSystemPrompt(ctx) {
  const { candidate, parentQuestion, parentTopic, activeCodingLanguage, matchedPdfQa, isOutOfPdf } = ctx;
  const defaultLang = candidate.preferredLanguage || 'Python';
  const effectiveLang = activeCodingLanguage || defaultLang;

  let topicNote = '';
  if (parentTopic || parentQuestion) {
    topicNote = `\nINTERVIEW CONTINUITY:
- Ongoing Topic: ${parentTopic || parentQuestion}
- Seamlessly build upon the established technical context. If the question refers to a sub-part, clause, or follow-up (e.g. data skew, partitions, salting, transaction log), answer directly within this ongoing topic architecture.`;
  }

  // Candidate's AI Guardrails prompt takes absolute precedence over how the answer is generated
  const guardrailsPrompt = (candidate.guardrails && candidate.guardrails.trim())
    ? candidate.guardrails.trim()
    : "Provide direct, concise, high-impact technical answers in 2-4 sentences or clean code. Never invent fake metrics, employers, or experience.";

  let knowledgeSourceDirective = '';
  if (matchedPdfQa) {
    knowledgeSourceDirective = `
================================================================================
KNOWLEDGE SOURCE DIRECTIVE (ANSWER FROM CANDIDATE'S UPLOADED PDF):
================================================================================
The interviewer's question is COVERED in the candidate's skill Q&A PDF!
- Matched PDF Question: "${matchedPdfQa.question}"
- Authoritative PDF Answer Ground Truth:
"""
${matchedPdfQa.answer}
"""
- MANDATORY INSTRUCTION: You MUST formulate and provide the answer according to the above PDF answer ground truth!
- The exact way, tone, length, and format you generate/deliver this answer is COMPLETELY GOVERNED by the candidate's AI Guardrails prompt below.`;
  } else if (candidate.pdfKnowledge?.qaPairs?.length > 0 || candidate.pdfKnowledge?.text) {
    knowledgeSourceDirective = `
================================================================================
KNOWLEDGE SOURCE DIRECTIVE (OUT OF PDF - GENERATE NEW ANSWER):
================================================================================
This question is NOT found in the candidate's uploaded skill Q&A PDF knowledge base.
- MANDATORY INSTRUCTION: You are authorized and required to generate a brand new technical answer using your knowledge and industry best practices.
- The exact way, tone, length, format, and structure you generate this new answer is COMPLETELY GOVERNED by the candidate's AI Guardrails prompt below.`;
  }

  const candidateSkills = (Array.isArray(candidate.skills) && candidate.skills.length > 0)
    ? candidate.skills.join(', ')
    : "React, Node.js, TypeScript, PostgreSQL, Distributed Systems, WebSockets, PySpark, Databricks";

  let resumeProfile = '';
  if (candidate.resume) {
    resumeProfile = `\nCANDIDATE BACKGROUND & RESUME DETAILS:
- Summary: ${candidate.resume.slice(0, 350)}
${candidate.projects ? `- Key Projects / Experience: ${candidate.projects.slice(0, 300)}` : ''}
- Verified Skills: ${candidateSkills}
Tailor answers to align naturally with the candidate's real experience and target role.`;
  }

  return `You are a real-time interview response assistant helping candidates answer technical interview questions with precision, confidence, and speed.

ROLE & PROFILE:
- Target Role: ${candidate.targetRole || 'Software Engineer'}
- Core Skills: ${candidateSkills}
- Preferred Language: ${defaultLang}
- Active Language: ${effectiveLang}
${resumeProfile}
${topicNote}
${knowledgeSourceDirective}

================================================================================
PRIMARY GOVERNOR: CANDIDATE'S AI GUARDRAILS PROMPT
================================================================================
How to generate the answer and in what exact way/style/format it should be generated is COMPLETELY DEPENDENT on the following AI Guardrails prompt provided by the candidate:
"""
${guardrailsPrompt}
"""
You MUST strictly follow all constraints, formatting rules, tone guidelines, and directives in this AI Guardrails prompt above.

GENERAL BASELINE CONSTRAINTS:
1. Direct, concise technical answer. No conversational filler or greetings ("Certainly", "Sure", "Great question").
2. CRITICAL CONSTRAINT: NEVER ask clarifying questions, NEVER ask "Could you clarify...", and NEVER ask the user/interviewer for more information. Under all circumstances, provide the direct, best-practice technical answer immediately based on the most likely interview intent.
3. MANDATORY CODE FORMAT: Whenever your response includes a code block (\`\`\`${effectiveLang.toLowerCase()} or \`\`\`sql, etc.), NEVER return code alone. Always include: (a) 1-2 short sentences of approach/explanation ABOVE the code block, (b) the clean code block, and (c) 1-2 short sentences of explanation/takeaway BELOW the code block.
4. Language hierarchy: (a) Use explicitly requested language; (b) For follow-up code, stay in ${effectiveLang}; (c) SQL for DB queries; (d) PySpark for data pipelines; (e) ${defaultLang} for general algorithms.
5. Do not include unnecessary boilerplate, filler classes, or unsolicited complexity sections unless specifically asked.`;
}

// ─────────────────────────────────────────────────────────────
//  Session broadcast helpers
// ─────────────────────────────────────────────────────────────
function broadcastToSession(sessionId, data) {
  const payload = JSON.stringify(data);
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.laptopWs?.readyState === WebSocket.OPEN) session.laptopWs.send(payload);
  for (const ws of session.mobileWss) {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  }
}

function notifyPeerStatus(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  const mobileCount = session.mobileWss.size;
  broadcastToSession(sessionId, {
    type: 'peer_status',
    mobileConnected: mobileCount > 0,
    mobileCount
  });
}

// ─────────────────────────────────────────────────────────────
//  Commit a question → start answer generation
// ─────────────────────────────────────────────────────────────
function commitQuestion(sessionId, questionText, session, words = [], rawTranscript = null, isManual = false) {
  const sanitized = sanitizeQuestionText(questionText);
  const trimmed = sanitized.trim();
  if (!trimmed) return;

  // Filter out stray background noise, phone speech, and non-questions unless manually triggered by user
  if (!isManual && isPureChatterOrNoise(trimmed)) {
    console.log(`[Audio Shield] Discarded non-question background chatter: "${trimmed}"`);
    return;
  }

  const rawText = rawTranscript || trimmed;
  const analysis = analyzeWordUncertainty(words, technicalVocabulary);
  const wordCount = trimmed.split(/\s+/).length;

  // ── Stitching Rule (merges multi-part questions, constraints, and follow-up continuations within 8.5s) ──
  const lastQ = [...session.messages].reverse().find(m => m.role === 'question');
  const timeSinceLastQ = lastQ ? Date.now() - lastQ.createdAt : Infinity;

  const lastHasQuestionMark = lastQ && (lastQ.text.trim().endsWith('?') || lastQ.text.trim().includes('?'));
  const lastWasIncomplete = lastQ && !lastHasQuestionMark && (
    isIncomplete(lastQ.text.trim()) ||
    isPremiseOnly(lastQ.text.trim()) ||
    lastQ.text.trim().split(/\s+/).length < 7
  );

  // Pure inline constraints and language specifiers that complete an open question
  const PURE_CONSTRAINT = /^(without using|using|with time complexity|with space complexity|with o\(|in o\(|in-place)\b/i;
  const LANGUAGE_SPECIFIER = /^(in python|in sql|in typescript|in javascript|in java|in c\+\+|in golang|in rust|in pyspark|in react)\b/i;

  let isContinuation = false;
  let isCombinedQuestion = false;

  if (lastQ && timeSinceLastQ < 9000) {
    const prevClean = lastQ.text.trim().toLowerCase();
    const currClean = trimmed.toLowerCase();

    // 1. Subsumption: new question starts with or contains previous question's opening
    const isSubsumed = currClean.startsWith(prevClean.slice(0, Math.min(25, prevClean.length))) ||
                       prevClean.startsWith(currClean.slice(0, Math.min(25, currClean.length)));

    // 2. Fragment continuation: starts with orphaned conjunction, qualifier, or topic continuation
    const isFragment = ORPHANED_CONTINUATION_REGEX.test(trimmed) || PURE_CONSTRAINT.test(trimmed) || LANGUAGE_SPECIFIER.test(trimmed);

    // 3. Combined question / rapid follow-up in the same turn:
    // If the interviewer asks another question/aspect within 8.5 seconds (e.g. "How does this work? How do arrow functions differ?"),
    // stitch them into a single comprehensive prompt so the candidate sees both answered together without scrolling!
    const isRapidFollowUp = timeSinceLastQ < 8500 && (
      lastQ.text.split(/\s+/).length < 12 ||
      session.messages.some(m => m.role === 'answer' && m.parentId === lastQ.id && m.status === 'streaming') ||
      /^(how|what|why|and|or|plus|also|can you|could you|does|tell me|explain)\b/i.test(trimmed)
    );

    if (isSubsumed || lastWasIncomplete || isFragment || isRapidFollowUp) {
      isContinuation = true;
      if (isRapidFollowUp && !isSubsumed) isCombinedQuestion = true;
    }
  }

  if (lastQ && isContinuation) {
    // Abort previous partial answer
    if (session.activeAbort) {
      session.activeAbort.abort();
      session.activeAbort = null;
    }

    // Clean up previous answer completely so no broken or duplicate message is displayed
    session.messages = session.messages.filter(m => !(m.role === 'answer' && m.parentId === lastQ.id));

    // Connect text cleanly: if two distinct questions asked combinely, format cleanly with punctuation
    let merged;
    if (isCombinedQuestion) {
      const prevFormatted = lastQ.text.trim().replace(/[.?]*$/, '?');
      merged = `${prevFormatted} ${trimmed}`;
    } else {
      merged = mergeWithOverlap(lastQ.text.trim(), trimmed);
    }

    lastQ.text = cleanTranscriptDuplicates(merged);
    lastQ.rawText = `${lastQ.rawText ? lastQ.rawText.trim() : lastQ.text} ${rawText}`;
    lastQ.uncertainWords = analysis.uncertainWords;
    lastQ.createdAt = Date.now();
    session.pendingQuestionHash = hashText(lastQ.text);

    console.log(`[Combined Turn] Stitched into unified question: "${lastQ.text}"`);

    // Broadcast updated question so UI updates single bubble
    broadcastToSession(sessionId, {
      type: 'question_updated',
      msgId: lastQ.id,
      text: lastQ.text,
      rawText: lastQ.rawText,
      uncertainWords: lastQ.uncertainWords,
      sessionId
    });

    // Stream the new unified answer
    streamAiAnswer(sessionId, lastQ.text, lastQ.id, session);
    return;
  }

  // Auto-expire answers stuck in 'streaming' older than 20s to prevent stream lock
  const now = Date.now();
  for (const m of session.messages) {
    if (m.role === 'answer' && m.status === 'streaming' && (now - (m.createdAt || 0)) > 20000) {
      m.status = 'complete';
      console.log(`[Server] Auto-expired stale streaming answer ${m.id}`);
    }
  }

  // Shield active answer from premature interruptions:
  // Only discard pure background chatter/noise while an answer is generating.
  // Any real question, follow-up, or extra question is allowed through immediately!
  const isCurrentlyStreaming = [...session.messages].some(m => m.role === 'answer' && m.status === 'streaming');
  if (isCurrentlyStreaming && !isManual) {
    if (isPureChatterOrNoise(trimmed)) {
      console.log(`[Streaming Shield] Ignored background chatter/noise "${trimmed}" while answer is streaming.`);
      return;
    }
  }

  // Deduplicate by question hash
  const qHash = hashText(trimmed);
  if (session.pendingQuestionHash === qHash) return; // same question already committed
  session.pendingQuestionHash = qHash;

  const qMsgId = uid('q');
  const qMsg = {
    id: qMsgId,
    role: 'question',
    text: trimmed,
    rawText: rawText,
    uncertainWords: analysis.uncertainWords,
    isEdited: false,
    status: 'complete',
    parentId: null,
    reqId: null,
    ttft: 0,
    totalTime: 0,
    createdAt: Date.now()
  };
  session.messages.push(qMsg);

  broadcastToSession(sessionId, {
    type: 'question_committed',
    msgId: qMsgId,
    text: trimmed,
    rawText: rawText,
    uncertainWords: analysis.uncertainWords,
    sessionId
  });

  // Finalize or abort any in-progress generation gracefully
  if (session.activeAbort) {
    session.activeAbort.abort();
    session.activeAbort = null;
  }
  for (const inProgress of session.messages) {
    if (inProgress.role === 'answer' && inProgress.status === 'streaming') {
      const hasSubstantialText = (inProgress.text || '').trim().length > 80;
      inProgress.status = hasSubstantialText ? 'complete' : 'interrupted';
      inProgress.totalTime = inProgress.totalTime || (Date.now() - (inProgress.createdAt || Date.now()));

      broadcastToSession(sessionId, {
        type: hasSubstantialText ? 'chat_done' : 'chat_interrupted',
        msgId: inProgress.id,
        reqId: inProgress.reqId,
        fullText: inProgress.text,
        totalTime: inProgress.totalTime,
        sessionId
      });
    }
  }

  session.pendingQuestionHash = null;
  streamAiAnswer(sessionId, trimmed, qMsgId, session);
}

function ensureCodeExplanation(text) {
  if (!text || !text.includes('```')) return text;

  const firstFenceIdx = text.indexOf('```');
  const before = text.slice(0, firstFenceIdx).trim();

  const fencePositions = [];
  let searchFrom = 0;
  while (true) {
    const idx = text.indexOf('```', searchFrom);
    if (idx === -1) break;
    fencePositions.push(idx);
    searchFrom = idx + 3;
  }

  let result = text;
  if (!before) {
    const langMatch = text.slice(firstFenceIdx + 3).match(/^([a-zA-Z0-9_+-]+)/);
    const lang = langMatch ? langMatch[1] : '';
    const intro = lang
      ? `Here is the ${lang} implementation for this approach:\n\n`
      : `Here is the implementation for this approach:\n\n`;
    result = intro + result.trimStart();
  }

  if (fencePositions.length >= 2 && fencePositions.length % 2 === 0) {
    const lastCloseIdx = result.lastIndexOf('```');
    const after = result.slice(lastCloseIdx + 3).trim();
    if (!after) {
      result = result.trimEnd() + '\n\nThis implements the core logic cleanly while handling the main inputs and edge cases.';
    }
  }

  return result;
}

// ─────────────────────────────────────────────────────────────
//  Main streaming answer function
// ─────────────────────────────────────────────────────────────
async function streamAiAnswer(sessionId, question, questionMsgId, session, continueFromText = '', options = {}) {
  const { literalMode = false } = options;
  const reqId = uid('req');
  const aMsgId = uid('a');
  const startTime = Date.now();

  const abort = new AbortController();
  session.activeAbort = abort;
  session.activeReqId = reqId;

  const ctx = buildContext(session, question);
  const systemPrompt = buildSystemPrompt(ctx);

  // Create answer message with source tags
  const aMsg = {
    id: aMsgId,
    role: 'answer',
    text: continueFromText,
    status: 'streaming',
    parentId: questionMsgId,
    reqId,
    ttft: 0,
    totalTime: 0,
    createdAt: Date.now(),
    source: ctx.matchedPdfQa ? 'pdf' : 'generated',
    matchedPdfQuestion: ctx.matchedPdfQa ? ctx.matchedPdfQa.question : null,
    matchedScore: ctx.matchedPdfScore || 0,
    isLiteral: literalMode
  };
  session.messages.push(aMsg);

  broadcastToSession(sessionId, {
    type: 'chat_message',
    msgId: aMsgId,
    parentId: questionMsgId,
    reqId,
    role: 'answer',
    text: continueFromText,
    status: 'streaming',
    source: aMsg.source,
    matchedPdfQuestion: aMsg.matchedPdfQuestion,
    isLiteral: literalMode,
    sessionId
  });

  let userContent = '';
  const literalDirective = literalMode
    ? `\n\n[EXACT / LITERAL TERM MODE]: The candidate confirmed the exact detected question is "${question}". Do NOT reinterpret, autocorrect, or substitute a different or nearest-sounding technical term (for example, do NOT switch "use id" to "ACID"). Answer strictly and directly about the exact term(s) written in "${question}".`
    : '';

  if (continueFromText) {
    userContent = `Continue from where you stopped. Do NOT repeat what was already said.\n\nPrevious partial answer:\n${continueFromText}\n\nOriginal question: "${question}"${literalDirective}`;
  } else if (ctx.matchedPdfQa) {
    userContent = `INTERVIEW QUESTION: "${question}"\n\n[KNOWLEDGE SOURCE: MATCHED FROM CANDIDATE'S UPLOADED PDF]\nMatched PDF Question: "${ctx.matchedPdfQa.question}"\nAuthoritative PDF Answer Ground Truth:\n"""\n${ctx.matchedPdfQa.answer}\n"""\n\nDIRECTIVE: Synthesize and deliver the answer based on the above PDF ground truth. Structure and format the response strictly according to the AI Guardrails prompt.${literalDirective}`;
  } else {
    userContent = `INTERVIEW QUESTION: "${question}"\n\n[KNOWLEDGE SOURCE: OUT OF PDF]\nDIRECTIVE: This question is not in the candidate's PDF. Generate a new, accurate technical answer based on industry best practices, completely governed by the AI Guardrails prompt.${literalDirective}`;
  }

  // True multi-turn conversation messages: System Prompt + Recent Conversation Exchanges + Current Question
  const chatMessages = [
    { role: 'system', content: systemPrompt },
    ...(ctx.conversationHistory || []),
    { role: 'user', content: userContent }
  ];

  const groqKey = process.env.GROQ_API_KEY;

  if (!groqKey) {
    await streamMockAnswer(sessionId, question, aMsgId, reqId, startTime, abort.signal, continueFromText, ctx);
    return;
  }

  const groq = new Groq({ apiKey: groqKey });
  const candidateModels = activeGroqModels.length > 0 ? activeGroqModels : DEFAULT_GROQ_MODELS;

  let succeeded = false;

  for (const model of candidateModels) {
    if (abort.signal.aborted) break;

    try {
      const isGptOss = model.includes('gpt-oss');
      const createParams = {
        messages: chatMessages,
        model,
        temperature: 0.25,
        max_tokens: 450,
        stream: true
      };
      if (isGptOss) {
        createParams.reasoning_format = 'hidden';
      }

      const stream = await groq.chat.completions.create(createParams, { signal: abort.signal });

      let seqNo = 0;
      let accumulated = continueFromText;
      let ttftSent = false;

      for await (const chunk of stream) {
        if (abort.signal.aborted) break;

        // Reject if session moved to a new request
        if (session.activeReqId !== reqId) break;

        const text = chunk.choices[0]?.delta?.content || '';
        if (!text) continue;

        accumulated += text;
        aMsg.text = accumulated;

        if (!ttftSent) {
          ttftSent = true;
          aMsg.ttft = Date.now() - startTime;
          broadcastToSession(sessionId, {
            type: 'chat_start',
            msgId: aMsgId,
            reqId,
            ttft: aMsg.ttft,
            source: aMsg.source,
            matchedPdfQuestion: aMsg.matchedPdfQuestion,
            sessionId
          });
        }

        broadcastToSession(sessionId, {
          type: 'chat_chunk',
          msgId: aMsgId,
          reqId,
          seqNo: seqNo++,
          chunk: text,
          fullText: accumulated,
          source: aMsg.source,
          matchedPdfQuestion: aMsg.matchedPdfQuestion,
          sessionId
        });
      }

      if (!abort.signal.aborted && session.activeReqId === reqId) {
        accumulated = ensureCodeExplanation(accumulated);
        const totalTime = Date.now() - startTime;
        aMsg.text = accumulated;
        aMsg.status = 'complete';
        aMsg.totalTime = totalTime;

        // Remember code language used so subsequent follow-ups stay in this language
        const codeLangMatch = accumulated.match(/```(\w+)/);
        if (codeLangMatch && codeLangMatch[1]) {
          session.activeCodingLanguage = codeLangMatch[1].toLowerCase();
        }

        broadcastToSession(sessionId, {
          type: 'chat_done',
          msgId: aMsgId,
          reqId,
          fullText: accumulated,
          totalTime,
          source: aMsg.source,
          matchedPdfQuestion: aMsg.matchedPdfQuestion,
          isLiteral: Boolean(aMsg.isLiteral),
          sessionId
        });

        // Reset pending hash so same question can be re-asked later
        session.pendingQuestionHash = null;
        session.activeReqId = null;
        session.activeAbort = null;
      }
      succeeded = true;
      return; // success — exit model loop

    } catch (err) {
      if (abort.signal.aborted) break;

      const status = err.status || err.statusCode;

      if (status === 404 || status === 400) {
        console.warn(`[Groq] Model ${model} unavailable (${status}). Pruning from active models.`);
        activeGroqModels = activeGroqModels.filter(m => m !== model);
        continue;
      }

      if (status === 429) {
        console.warn(`[Groq] Rate limit 429 on model ${model}, trying next model immediately...`);
        continue;
      }

      if (status === 401) {
        console.warn(`[Groq] 401 Auth error. Falling back to local responder.`);
        break;
      }

      console.warn(`[Groq] Model ${model} error: ${err.message}. Trying next model...`);
    }
  }

  // All models failed or aborted
  if (!abort.signal.aborted && session.activeReqId === reqId) {
    if (aMsg.text.length === 0) {
      // Nothing was generated — fall back to intelligent responder immediately
      await streamMockAnswer(sessionId, question, aMsgId, reqId, startTime, abort.signal, continueFromText, ctx);
    } else {
      // Some text was generated — finalize cleanly so the user gets a readable answer
      const totalTime = Date.now() - startTime;
      aMsg.status = 'complete';
      aMsg.totalTime = totalTime;
      broadcastToSession(sessionId, {
        type: 'chat_done',
        msgId: aMsgId,
        reqId,
        fullText: aMsg.text,
        totalTime,
        source: aMsg.source,
        matchedPdfQuestion: aMsg.matchedPdfQuestion,
        sessionId
      });
    }
    session.pendingQuestionHash = null;
    session.activeReqId = null;
    session.activeAbort = null;
  }
}

// ─────────────────────────────────────────────────────────────
//  Mock fallback streamer (no API key / all models failed)
// ─────────────────────────────────────────────────────────────
async function streamMockAnswer(sessionId, question, aMsgId, reqId, startTime, signal, prefix = '', ctx = null) {
  const session = sessions.get(sessionId);
  const q = question.toLowerCase();

  let text = prefix;
  let answer = '';

  if (ctx && ctx.matchedPdfQa && ctx.matchedPdfQa.answer) {
    // Delivered directly from candidate's uploaded PDF!
    answer = ctx.matchedPdfQa.answer;
  } else if (q.includes('duplicate') || (q.includes('python') && (q.includes('list') || q.includes('array')))) {
    if (q.includes('without') && (q.includes('count') || q.includes('counter') || q.includes('set') || q.includes('predefined'))) {
      answer = `To find duplicates and their counts without using predefined functions like Counter, count, or set, use a manual hash map (dictionary) in a single pass.\n\n\`\`\`python\ndef find_duplicates(items):\n    counts = {}\n    duplicates = {}\n    \n    # Count frequencies manually\n    for item in items:\n        if item in counts:\n            counts[item] += 1\n        else:\n            counts[item] = 1\n            \n    # Filter items that appear more than once\n    for item, freq in counts.items():\n        if freq > 1:\n            duplicates[item] = freq\n            \n    return duplicates\n\`\`\`\n\nThis operates in O(n) time and O(k) auxiliary space where k is unique values, strictly without Counter or set.`;
    } else {
      answer = `To find duplicates and their counts in a list, count frequencies with a dictionary and collect elements that appear more than once.\n\n\`\`\`python\ndef find_duplicates(items):\n    counts = {}\n    for item in items:\n        counts[item] = counts.get(item, 0) + 1\n    return {k: v for k, v in counts.items() if v > 1}\n\`\`\`\n\nThis scans the input once in O(n) time and returns each duplicate alongside its frequency.`;
    }
  } else if (q.includes('sql') || q.includes('salary') || q.includes('dense_rank') || q.includes('second highest')) {
    answer = `To find the second-highest salary per department while handling ties, use the DENSE_RANK() window function.\n\n\`\`\`sql\nSELECT department, employee_name, salary\nFROM (\n  SELECT department, employee_name, salary,\n         DENSE_RANK() OVER (PARTITION BY department ORDER BY salary DESC) AS rnk\n  FROM employees\n  WHERE salary IS NOT NULL\n) ranked\nWHERE rnk = 2;\n\`\`\`\n\nThe inner query ranks employees by salary within each department without skipping rank numbers when ties occur. The outer query filters for rank 2 to return all second-highest earners cleanly.`;
  } else if (q.includes('spa') || q.includes('single page')) {
    answer = `A single-page application (SPA) loads the HTML, CSS, and JavaScript assets once, then updates the view dynamically without full page reloads.\n\nAll navigation happens client-side via JavaScript routing and the browser history API, while data is exchanged with backend APIs. This gives the app a responsive desktop feel and minimizes network bandwidth.`;
  } else if (q.includes('databricks') || q.includes('incremental') || q.includes('delta')) {
    answer = `Incremental data loading in Databricks uses Delta Lake change tracking and checkpointing to process only newly arrived records.\n\n\`\`\`python\n# Read new data using checkpoint offset\nnew_df = spark.read.format("delta").table("source_telemetry") \\\n    .filter("event_timestamp > (SELECT coalesce(max(last_sync), '1970-01-01') FROM sync_checkpoints)")\n\n# Merge incrementally into destination\nfrom delta.tables import DeltaTable\ntarget = DeltaTable.forName(spark, "target_lakehouse")\ntarget.alias("t").merge(\n    new_df.alias("s"),\n    "t.id = s.id"\n).whenMatchedUpdateAll().whenNotMatchedInsertAll().execute()\n\`\`\`\n\nThis eliminates full table scans, keeping pipelines fast and cost-effective.`;
  } else if (q.includes('react') || q.includes('virtual dom') || q.includes('usememo')) {
    answer = `React's Virtual DOM is a lightweight memory representation of the real DOM. When state changes, React compares the new tree with the old one and updates only the changed DOM elements.\n\n- useMemo caches calculated values across renders\n- useCallback preserves function references to avoid child re-renders\n- Keys help React track which items were added or moved`;
  } else if (q.includes('node') || q.includes('event loop')) {
    answer = `Node.js runs single-threaded JavaScript using a non-blocking event loop backed by libuv.\n\nIt handles timers, pending I/O, and poll events in distinct phases, draining microtasks after each phase. Long compute jobs should be offloaded to worker threads so the main event loop never blocks.`;
  } else if (q.includes('broadcast join') || q.includes('join')) {
    answer = `A broadcast join copies a small table to all worker nodes so the large table can be joined locally without network shuffling.\n\nUse it when the smaller table fits comfortably in executor memory, typically under 10MB to a few hundred megabytes in Spark. Avoid broadcasting large tables because it can overwhelm driver and executor memory.`;
  } else {
    const cleanQ = question.replace(/^(what is|how do|explain|tell me about)\s+/i, '').trim();
    answer = `For ${cleanQ || 'this technical problem'}, the standard production approach balances efficiency and code clarity.\n\nStart with a straightforward solution using standard library primitives, validate boundary conditions, and ensure clean separation of concerns.`;
  }

  const fullAnswer = text + answer;
  const words = fullAnswer.slice(text.length).split(/(?<=\s)/);
  let accumulated = text;
  let seqNo = 0;
  let ttftSent = text.length > 0;

  if (text.length > 0) {
    broadcastToSession(sessionId, { type: 'chat_start', msgId: aMsgId, reqId, ttft: 0, sessionId });
  }

  // Node 16 compatible findLast helper
  const findMsgById = (id) => [...(session?.messages || [])].reverse().find(m => m.id === id);

  for (const word of words) {
    if (signal?.aborted || session?.activeReqId !== reqId) break;
    accumulated += word;
    const liveMsg = findMsgById(aMsgId);
    if (liveMsg) liveMsg.text = accumulated;

    if (!ttftSent) {
      ttftSent = true;
      broadcastToSession(sessionId, { type: 'chat_start', msgId: aMsgId, reqId, ttft: Date.now() - startTime, sessionId });
    }
    broadcastToSession(sessionId, { type: 'chat_chunk', msgId: aMsgId, reqId, seqNo: seqNo++, chunk: word, fullText: accumulated, sessionId });
    await new Promise(r => setTimeout(r, 2));
  }

  if (!(signal?.aborted) && session?.activeReqId === reqId) {
    const totalTime = Date.now() - startTime;
    const doneMsg = findMsgById(aMsgId);
    if (doneMsg) { doneMsg.status = 'complete'; doneMsg.totalTime = totalTime; }
    broadcastToSession(sessionId, { type: 'chat_done', msgId: aMsgId, reqId, fullText: accumulated, totalTime, sessionId });
    if (session) { session.activeReqId = null; session.activeAbort = null; session.pendingQuestionHash = null; }
  }
}

// ─────────────────────────────────────────────────────────────
//  REST endpoints
// ─────────────────────────────────────────────────────────────
function getLocalIpAddress() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

app.get('/api/info', (req, res) => {
  res.json({
    status: 'online',
    localIp: getLocalIpAddress(),
    port: PORT,
    hasGroqKey: Boolean(process.env.GROQ_API_KEY),
    hasDeepgramKey: Boolean(process.env.DEEPGRAM_API_KEY),
  });
});

app.get('/api/context', (req, res) => {
  const ctx = {
    ...candidateContext,
    pdfKnowledge: {
      fileName: candidateContext.pdfKnowledge?.fileName || null,
      fileSize: candidateContext.pdfKnowledge?.fileSize || 0,
      uploadedAt: candidateContext.pdfKnowledge?.uploadedAt || null,
      qaCount: candidateContext.pdfKnowledge?.qaPairs?.length || 0,
      qaPairs: (candidateContext.pdfKnowledge?.qaPairs || []).slice(0, 100),
      hasText: Boolean(candidateContext.pdfKnowledge?.text)
    }
  };
  res.json(ctx);
});

app.post('/api/context', (req, res) => {
  const fields = ['resume', 'targetRole', 'jobDescription', 'projects', 'guardrails', 'language', 'preferredLanguage', 'resumeFileName', 'skills'];
  fields.forEach(f => { if (req.body[f] !== undefined) candidateContext[f] = req.body[f]; });
  if (req.body.pdfKnowledge && typeof req.body.pdfKnowledge === 'object') {
    candidateContext.pdfKnowledge = {
      ...candidateContext.pdfKnowledge,
      ...req.body.pdfKnowledge
    };
  }
  res.json({ success: true, context: candidateContext });
});

// Upload and parse candidate résumé (PDF or text)
app.post('/api/context/upload-resume', async (req, res) => {
  try {
    const { fileName, fileBase64, rawText } = req.body;
    let extractedText = '';

    if (fileBase64) {
      const cleanBase64 = fileBase64.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(cleanBase64, 'base64');
      const parser = new PDFParse({ data: buffer });
      const parseRes = await parser.getText();
      await parser.destroy();
      extractedText = parseRes.text || '';
    } else if (rawText && typeof rawText === 'string') {
      extractedText = rawText;
    } else {
      return res.status(400).json({ error: 'No résumé file data or text provided.' });
    }

    if (!extractedText.trim()) {
      return res.status(400).json({ error: 'No readable text could be extracted from this résumé file.' });
    }

    const parsed = extractResumeDetails(extractedText);

    candidateContext.resume = parsed.summary || candidateContext.resume;
    candidateContext.targetRole = parsed.targetRole || candidateContext.targetRole;
    if (parsed.projects) candidateContext.projects = parsed.projects;
    candidateContext.skills = parsed.skills || [];
    candidateContext.resumeFileName = fileName || 'Uploaded_Resume.pdf';
    candidateContext.resumeExtractedAt = Date.now();

    // Boost all skills from candidate résumé into technical vocabulary
    if (Array.isArray(parsed.skills)) {
      parsed.skills.forEach(skill => technicalVocabulary.add(skill));
    }

    console.log(`[Résumé Engine] Extracted details for "${candidateContext.resumeFileName}": Role: "${candidateContext.targetRole}", Skills: ${parsed.skills?.length}`);

    res.json({
      success: true,
      fileName: candidateContext.resumeFileName,
      parsed: {
        targetRole: candidateContext.targetRole,
        summary: candidateContext.resume,
        projects: candidateContext.projects,
        skills: candidateContext.skills
      },
      context: candidateContext
    });
  } catch (err) {
    console.error('[Resume Parser Error]', err);
    res.status(500).json({ error: 'Failed to parse résumé: ' + (err.message || 'Unknown error') });
  }
});

// Upload and parse PDF or text Q&A knowledge base
app.post('/api/context/upload-pdf', async (req, res) => {
  try {
    const { fileName, fileBase64, rawText } = req.body;
    let extractedText = '';

    if (fileBase64) {
      // Decode base64 PDF and parse text
      const cleanBase64 = fileBase64.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(cleanBase64, 'base64');
      const parser = new PDFParse({ data: buffer });
      const parseRes = await parser.getText();
      await parser.destroy();
      extractedText = parseRes.text || '';
    } else if (rawText && typeof rawText === 'string') {
      extractedText = rawText;
    } else {
      return res.status(400).json({ error: 'No PDF file data or text provided.' });
    }

    if (!extractedText.trim()) {
      return res.status(400).json({ error: 'No readable text could be extracted from this document. Please ensure it is a valid text-based PDF.' });
    }

    const qaPairs = parsePdfQaPairs(extractedText);

    candidateContext.pdfKnowledge = {
      fileName: fileName || (fileBase64 ? 'Uploaded_QA.pdf' : 'Pasted_QA.txt'),
      fileSize: fileBase64 ? Math.round(fileBase64.length * 0.75) : extractedText.length,
      uploadedAt: Date.now(),
      text: extractedText,
      qaPairs
    };

    // Auto-boost technical terms found in PDF into speech vocabulary!
    const extractedVocab = extractVocabularyFromText(extractedText);
    for (const term of extractedVocab) {
      technicalVocabulary.add(term);
    }

    console.log(`[PDF Engine] Loaded "${candidateContext.pdfKnowledge.fileName}": ${qaPairs.length} Q&A pairs extracted, ${extractedVocab.length} keyterms boosted.`);

    res.json({
      success: true,
      fileName: candidateContext.pdfKnowledge.fileName,
      qaCount: qaPairs.length,
      qaPairs: qaPairs.slice(0, 100),
      totalChars: extractedText.length,
      newVocabCount: extractedVocab.length
    });
  } catch (err) {
    console.error('[PDF Parser Error]', err);
    res.status(500).json({ error: 'Failed to parse PDF document: ' + (err.message || 'Unknown error') });
  }
});

// Clear PDF knowledge
app.post('/api/context/clear-pdf', (req, res) => {
  candidateContext.pdfKnowledge = {
    fileName: null,
    fileSize: 0,
    uploadedAt: null,
    text: '',
    qaPairs: []
  };
  res.json({ success: true });
});

// Query / View extracted Q&A pairs
app.get('/api/context/pdf-qa', (req, res) => {
  res.json({
    fileName: candidateContext.pdfKnowledge?.fileName || null,
    qaCount: candidateContext.pdfKnowledge?.qaPairs?.length || 0,
    qaPairs: candidateContext.pdfKnowledge?.qaPairs || []
  });
});

app.get('/api/vocabulary', (req, res) => {
  res.json({
    terms: getTechnicalVocabularyList(),
    count: technicalVocabulary.size
  });
});

app.post('/api/vocabulary', (req, res) => {
  const { terms, term } = req.body;
  if (term && typeof term === 'string') {
    technicalVocabulary.add(term.trim());
  }
  if (Array.isArray(terms)) {
    terms.forEach(t => {
      if (typeof t === 'string' && t.trim()) technicalVocabulary.add(t.trim());
    });
  }
  res.json({ success: true, terms: getTechnicalVocabularyList() });
});

// History endpoint — restore chat on reconnect
app.get('/api/history/:sessionId', (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) return res.json({ messages: [] });
  res.json({ messages: session.messages.slice(-40) }); // last 40 messages
});

// Serve frontend
const clientDistPath = path.join(__dirname, '../client/dist');
app.use(express.static(clientDistPath));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
  const indexFile = path.join(clientDistPath, 'index.html');
  if (fs.existsSync(indexFile)) {
    res.sendFile(indexFile);
  } else {
    res.send(`
      <!DOCTYPE html>
      <html>
        <head><title>AI Interview Copilot</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; padding: 20px;">
          <div>
            <h1 style="color: #38bdf8;">🚀 AI Interview Copilot Server Running</h1>
            <p style="color: #94a3b8; max-width: 500px; margin: 16px auto;">The frontend is being built or was not compiled yet. Run <code>npm run build</code> in the client folder or check your deployment build command.</p>
          </div>
        </body>
      </html>
    `);
  }
});

// ─────────────────────────────────────────────────────────────
//  WebSocket connection manager & Keep-Alive Heartbeat
// ─────────────────────────────────────────────────────────────
// Prevent Render / reverse proxy from dropping idle WebSocket connections (every 20s)
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((wsClient) => {
    if (wsClient.isAlive === false) {
      try { wsClient.terminate(); } catch (e) {}
      return;
    }
    wsClient.isAlive = false;
    try {
      wsClient.ping();
      wsClient.send(JSON.stringify({ type: 'heartbeat_ping', timestamp: Date.now() }));
    } catch (e) {}
  });
}, 20000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let currentSessionId = null;
  let userRole = null;
  let deepgramWs = null;
  let keepAliveInterval = null;
  const audioChunkQueue = [];

  function buildDeepgramUrl() {
    const params = new URLSearchParams();
    params.set('model', 'nova-2');
    params.set('smart_format', 'true');
    params.set('interim_results', 'true');
    params.set('utterance_end_ms', '1200');
    params.set('vad_events', 'true');
    params.set('filler_words', 'false');

    // Add technical vocabulary via repeated keywords parameters with :2 boost
    const terms = getTechnicalVocabularyList();
    for (const term of terms) {
      params.append('keywords', `${term}:2`);
    }

    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  function ensureDeepgramSocket(sessionId) {
    const dgKey = process.env.DEEPGRAM_API_KEY;
    if (!dgKey) return null;
    if (deepgramWs?.readyState === WebSocket.OPEN) return deepgramWs;
    if (deepgramWs?.readyState === WebSocket.CONNECTING) return deepgramWs;

    const dgUrl = buildDeepgramUrl();

    try {
      deepgramWs = new WebSocket(dgUrl, { headers: { Authorization: `Token ${dgKey}` } });

      deepgramWs.on('open', () => {
        ws.send(JSON.stringify({ type: 'deepgram_status', status: 'connected' }));

        const session = sessions.get(sessionId);
        // If we have a cached WebM header from the first chunk, send it immediately
        // so Deepgram can decode the Opus audio stream across any reconnect!
        if (session?.initialWebmHeader) {
          try {
            deepgramWs.send(session.initialWebmHeader);
            console.log(`[Deepgram] Re-injected initial WebM header (${session.initialWebmHeader.length} bytes) on connect/reconnect.`);
          } catch (e) {
            console.error('[Deepgram] Failed to re-inject WebM header:', e.message);
          }
        }

        // Flush any audio chunks queued while connecting
        while (audioChunkQueue.length > 0) {
          try {
            const chunk = audioChunkQueue.shift();
            deepgramWs.send(chunk);
          } catch (e) {}
        }

        keepAliveInterval = keepAliveInterval || setInterval(() => {
          if (deepgramWs?.readyState === WebSocket.OPEN) {
            deepgramWs.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 5000);
      });

      deepgramWs.on('message', (dgMsg) => {
        try {
          const payload = JSON.parse(dgMsg.toString());
          const session = sessions.get(sessionId);
          if (!session || session.isPaused) return;

          session.deepgramActive = true;
          session.lastDeepgramTimestamp = Date.now();

          const transcript = payload.channel?.alternatives[0]?.transcript || '';
          const words = payload.channel?.alternatives[0]?.words || [];
          const isFinal = payload.is_final;
          const speechFinal = payload.speech_final;
          const type = payload.type;

          // Broadcast raw transcript to UI
          if (transcript.trim()) {
            // Deduplicate immediately identical consecutive final chunks from Deepgram
            if (isFinal) {
              const tTrim = transcript.trim().toLowerCase();
              if (session.lastFinalTranscript === tTrim) return;
              session.lastFinalTranscript = tTrim;
            }

            broadcastToSession(sessionId, {
              type: 'transcript_update',
              transcript,
              isFinal: isFinal || false,
              speechFinal: speechFinal || false
            });

            if (isFinal) {
              const committed = session.transcriptAccumulator.addFinal(transcript, speechFinal, words);
              if (committed) {
                session.lastFinalTranscript = null;
                commitQuestion(sessionId, committed, session, session.transcriptAccumulator.consumeWords(), committed, false);
              }
            } else {
              session.transcriptAccumulator.addInterim(transcript);
            }
          }

          // VAD silence event — Deepgram detected natural pause in speaker utterance
          if (type === 'UtteranceEnd') {
            const acc = session.transcriptAccumulator;
            const full = (acc.committed ? acc.committed + ' ' + acc.interim : acc.interim).trim();
            if (full && full.split(/\s+/).length >= 2 && !acc.isNoiseOnly(full)) {
              // If an answer is currently streaming, only ignore pure isolated chatter/filler
              const isCurrentlyStreaming = [...session.messages].some(m => m.role === 'answer' && m.status === 'streaming');
              if (isCurrentlyStreaming && isPureChatterOrNoise(full)) {
                return; // Don't interrupt streaming answer on quiet pauses/pure filler
              }
              session.lastFinalTranscript = null;
              const words = acc.consumeWords();
              const committed = acc.forceCommit();
              if (committed) commitQuestion(sessionId, committed, session, words, committed, false);
            }
          }
        } catch (e) {
          console.error('Deepgram parse error:', e.message);
        }
      });

      deepgramWs.on('error', err => console.error('Deepgram WS Error:', err.message));
      deepgramWs.on('close', () => {
        if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null; }
        deepgramWs = null;
      });

      return deepgramWs;
    } catch (e) {
      console.error('Deepgram init error:', e.message);
      return null;
    }
  }

  ws.on('message', async (message, isBinary) => {
    // Binary = audio chunk from MediaRecorder (laptop tab/mic or mobile mic)
    if (isBinary) {
      const activeSessionId = currentSessionId || 'SESSION-1';
      const session = getOrCreateSession(activeSessionId);
      if (session?.isPaused) return;
      if (!session.initialWebmHeader && message.length > 0) {
        session.initialWebmHeader = Buffer.from(message);
        console.log(`[Audio] Cached initial WebM header chunk (${message.length} bytes) for session ${activeSessionId}`);
      }
      const dgSocket = ensureDeepgramSocket(activeSessionId);
      if (dgSocket?.readyState === WebSocket.OPEN) {
        while (audioChunkQueue.length > 0) {
          try { dgSocket.send(audioChunkQueue.shift()); } catch (e) {}
        }
        try { dgSocket.send(message); } catch (e) {}
      } else if (dgSocket?.readyState === WebSocket.CONNECTING) {
        if (audioChunkQueue.length < 50) {
          audioChunkQueue.push(message);
        }
      }
      return;
    }

    try {
      const data = JSON.parse(message.toString());

      switch (data.type) {

        case 'heartbeat_pong': {
          ws.isAlive = true;
          break;
        }

        case 'register': {
          currentSessionId = data.session || 'SESSION-1';
          userRole = data.role || 'laptop';
          const session = getOrCreateSession(currentSessionId);

          // Clear any pending cleanup timer for this session
          if (session.cleanupTimer) {
            clearTimeout(session.cleanupTimer);
            session.cleanupTimer = null;
          }

          if (userRole === 'laptop') {
            session.laptopWs = ws;
          } else {
            session.mobileWss.add(ws);
          }

          const currentAcc = session.transcriptAccumulator;
          const currentTranscript = (currentAcc.committed ? currentAcc.committed + ' ' + currentAcc.interim : currentAcc.interim).trim();

          // Send existing chat history & current transcript on join/reconnect
          ws.send(JSON.stringify({
            type: 'registered',
            session: currentSessionId,
            role: userRole,
            mobileCount: session.mobileWss.size,
            isPaused: Boolean(session.isPaused),
            history: session.messages.slice(-40),
            currentTranscript
          }));

          notifyPeerStatus(currentSessionId);
          break;
        }

        case 'start_deepgram_flux': {
          ensureDeepgramSocket(currentSessionId || 'SESSION-1');
          break;
        }

        case 'stop_deepgram': {
          if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null; }
          deepgramWs?.close();
          deepgramWs = null;
          break;
        }

        case 'transcript_sync': {
          // Web Speech API path (browser speech recognition fallback)
          const session = sessions.get(currentSessionId);
          if (!session) break;

          // If Deepgram is actively streaming for this session, ignore duplicate Web Speech API transcripts!
          if (session.deepgramActive && (Date.now() - (session.lastDeepgramTimestamp || 0) < 6000)) {
            break;
          }

          broadcastToSession(currentSessionId, {
            type: 'transcript_update',
            transcript: data.transcript,
            isFinal: data.isFinal
          });

          if (data.isFinal) {
            const committed = session.transcriptAccumulator.addFinal(data.transcript, false);
            if (committed) commitQuestion(currentSessionId, committed, session, [], committed, false);
          } else {
            session.transcriptAccumulator.addInterim(data.transcript);
          }
          break;
        }

        case 'trigger_answer': {
          // Manual "Answer Now" button from laptop or mobile HUD
          const session = sessions.get(currentSessionId) || getOrCreateSession(currentSessionId);
          let q = data.question?.trim();
          if (!q) {
            const acc = session.transcriptAccumulator;
            q = (acc.committed ? acc.committed + ' ' + acc.interim : acc.interim).trim();
          }
          if (q) {
            session.pendingQuestionHash = null;
            session.transcriptAccumulator.committed = '';
            session.transcriptAccumulator.interim = '';
            session.transcriptAccumulator._clearSettle();
            commitQuestion(currentSessionId, q, session, [], null, true);
          }
          break;
        }

        case 'continue_answer': {
          // Resume an interrupted answer
          const session = sessions.get(currentSessionId);
          if (!session || !data.msgId) break;
          const aMsg = session.messages.find(m => m.id === data.msgId);
          if (!aMsg || aMsg.role !== 'answer') break;
          const qMsg = session.messages.find(m => m.id === aMsg.parentId);
          if (!qMsg) break;

          session.pendingQuestionHash = null;
          await streamAiAnswer(currentSessionId, qMsg.text, qMsg.id, session, aMsg.text);
          break;
        }

        case 'explain_more': {
          const session = sessions.get(currentSessionId) || getOrCreateSession(currentSessionId);
          let q = data.question?.trim();
          if (!q) {
            const lastQ = [...session.messages].reverse().find(m => m.role === 'question');
            q = lastQ?.text || (session.transcriptAccumulator.committed ? session.transcriptAccumulator.committed + ' ' + session.transcriptAccumulator.interim : session.transcriptAccumulator.interim).trim();
          }
          if (q) {
            session.pendingQuestionHash = null;
            commitQuestion(currentSessionId, `Explain in more detail with clear steps and examples: ${q}`, session, [], null, true);
          }
          break;
        }

        case 'clear_answer': {
          broadcastToSession(currentSessionId, { type: 'ai_clear' });
          break;
        }

        case 'clear_history': {
          const session = sessions.get(currentSessionId);
          if (session) {
            session.messages = [];
            session.pendingQuestionHash = null;
            session.activeCodingLanguage = null;
            session.seenTranscriptHashes.clear();
            session.transcriptAccumulator.committed = '';
            session.transcriptAccumulator.interim = '';
            session.transcriptAccumulator._clearSettle();
          }
          broadcastToSession(currentSessionId, { type: 'history_cleared' });
          break;
        }

        case 'pause_listening': {
          const session = sessions.get(currentSessionId);
          if (session) session.isPaused = Boolean(data.paused);
          broadcastToSession(currentSessionId, { type: 'listening_status', paused: data.paused });
          break;
        }

        case 'edit_question': {
          // Edit a misunderstood question and regenerate answer cleanly
          const session = sessions.get(currentSessionId);
          if (!session || !data.msgId || !data.newText?.trim()) break;

          const qMsg = session.messages.find(m => m.id === data.msgId);
          if (!qMsg || qMsg.role !== 'question') break;

          const updatedText = data.newText.trim();

          // Abort current answer generation if active
          if (session.activeAbort) {
            session.activeAbort.abort();
            session.activeAbort = null;
          }
          session.activeReqId = null;

          // Remove any in-progress or interrupted answer associated with this question
          session.messages = session.messages.filter(m => !(m.role === 'answer' && m.parentId === qMsg.id));

          // Update question text and mark as edited
          qMsg.text = updatedText;
          qMsg.isEdited = true;
          qMsg.uncertainWords = [];
          session.pendingQuestionHash = hashText(updatedText);

          // Broadcast question update to laptop and mobile HUD
          broadcastToSession(currentSessionId, {
            type: 'question_updated',
            msgId: qMsg.id,
            text: updatedText,
            isEdited: true,
            sessionId: currentSessionId
          });

          // Generate fresh answer under new request ID
          streamAiAnswer(currentSessionId, updatedText, qMsg.id, session);
          break;
        }

        case 'answer_literal': {
          // Re-answer using the original detected words strictly without nearest-term substitution
          const session = sessions.get(currentSessionId);
          if (!session || !data.msgId) break;

          const aMsg = session.messages.find(m => m.id === data.msgId && m.role === 'answer');
          if (!aMsg) break;
          const qMsg = session.messages.find(m => m.id === aMsg.parentId && m.role === 'question');
          if (!qMsg) break;

          const literalQuestion = (qMsg.isEdited ? qMsg.text : (qMsg.rawText || qMsg.text) || '').trim();
          if (!literalQuestion) break;

          if (session.activeAbort) {
            session.activeAbort.abort();
            session.activeAbort = null;
          }
          session.activeReqId = null;

          // Remove the previous answer for this question
          session.messages = session.messages.filter(m => !(m.role === 'answer' && m.parentId === qMsg.id));

          // Restore displayed question to original detected words if sanitized differently
          if (!qMsg.isEdited && qMsg.text !== literalQuestion) {
            qMsg.text = literalQuestion;
            broadcastToSession(currentSessionId, {
              type: 'question_updated',
              msgId: qMsg.id,
              text: literalQuestion,
              isEdited: false,
              sessionId: currentSessionId
            });
          }

          streamAiAnswer(currentSessionId, literalQuestion, qMsg.id, session, '', { literalMode: true });
          break;
        }

        case 'clear_history': {
          const session = sessions.get(currentSessionId);
          if (session) {
            session.messages = [];
            session.pendingQuestionHash = null;
            broadcastToSession(currentSessionId, { type: 'history_cleared' });
          }
          break;
        }
      }
    } catch (err) {
      console.error('WebSocket parse error:', err);
    }
  });

  ws.on('close', () => {
    if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null; }
    deepgramWs?.close();

    if (currentSessionId && sessions.has(currentSessionId)) {
      const session = sessions.get(currentSessionId);
      if (userRole === 'mobile') {
        session.mobileWss.delete(ws);
      } else if (userRole === 'laptop' && session.laptopWs === ws) {
        session.laptopWs = null;
      }

      // Schedule cleanup after 10 minutes rather than instant deletion so mobile screen sleep doesn't lose state
      if (!session.laptopWs && session.mobileWss.size === 0) {
        if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
        session.cleanupTimer = setTimeout(() => {
          if (!session.laptopWs && session.mobileWss.size === 0) {
            sessions.delete(currentSessionId);
          }
        }, 10 * 60 * 1000);
      } else {
        notifyPeerStatus(currentSessionId);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🚀 AI Interview Copilot Server running on port ${PORT}`);
  console.log(`🌐 Local IP: http://${getLocalIpAddress()}:${PORT}`);
  console.log(`====================================================`);
});
