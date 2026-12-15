'use strict';

const MAX_CHARS_PER_BATCH = 3000;
const MAX_SEGMENTS_PER_BATCH = 40;
const MAX_EDIT_RATIO = 0.2;

const SYSTEM_PROMPT = [
  '你是语音转写文本的校对器。只做校对，不做改写。',
  '规则：',
  '1. 只纠正明显的同音字、错别字和专有名词错误；不确定时保留原文。',
  '2. 只在缺少标点处补充标点；不删除、不移动已有标点。',
  '3. 不删除口癖、语气词或重复词；不合并、不拆分句子；不调整语序；不增删信息。',
  '4. 每个片段的字符改动不得超过原片段的 20%；超过时保留原文。',
  '5. 只输出 JSON，不要输出解释或 Markdown 代码块。',
  '6. 输出格式：{"segments":[{"id":0,"text":"..."}],"paragraphBreaks":[3,8]}',
  '7. id 必须与输入一致，顺序和数量不得变化。',
  '8. paragraphBreaks 是话题切换处的片段 id（在该片段之前换段），必须递增；没有话题切换时输出空数组。',
].join('\n');

function toCodePoints(text) {
  return Array.from(String(text || ''));
}

function charEditDistance(left, right) {
  const a = toCodePoints(left);
  const b = toCodePoints(right);
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array(b.length + 1);
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

function normalizeCorrectionSegments(segments) {
  return (Array.isArray(segments) ? segments : [])
    .map((segment, index) => {
      const text = String(segment && segment.text || '').trim();
      if (!text) return null;
      return {
        id: index,
        text,
        startMs: segment.startMs,
        endMs: segment.endMs,
        ...(segment.speaker ? { speaker: segment.speaker } : {}),
      };
    })
    .filter(Boolean);
}

function buildCorrectionBatches(segments, options = {}) {
  const maxChars = Math.max(1, Number(options.maxChars) || MAX_CHARS_PER_BATCH);
  const maxSegments = Math.max(1, Number(options.maxSegments) || MAX_SEGMENTS_PER_BATCH);
  const batches = [];
  let current = [];
  let chars = 0;
  for (const segment of normalizeCorrectionSegments(segments)) {
    const size = toCodePoints(segment.text).length;
    if (current.length && (chars + size > maxChars || current.length >= maxSegments)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(segment);
    chars += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

function buildCorrectionMessages(batch, context = {}) {
  const lines = batch.map((segment) => `[${segment.id}] ${segment.text}`);
  const contextLines = [];
  if (context.before) contextLines.push(`前文（只读）：[${context.before.id}] ${context.before.text}`);
  if (context.after) contextLines.push(`后文（只读）：[${context.after.id}] ${context.after.text}`);
  const glossary = (Array.isArray(context.glossary) ? context.glossary : [])
    .map((term) => String(term || '').trim())
    .filter(Boolean)
    .slice(0, 40);
  const glossaryLine = glossary.length
    ? `专有名词（必须按下列写法输出）：${glossary.join('、')}。如果片段里有发音相近的错误写法，纠正为下列写法。`
    : '';
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        ...contextLines,
        ...(contextLines.length ? [''] : []),
        ...(glossaryLine ? [glossaryLine, ''] : []),
        '请校对以下片段，只输出 JSON：',
        ...lines,
      ].join('\n'),
    },
  ];
}

function extractJsonObject(content) {
  const text = String(content || '').trim();
  if (!text) throw Object.assign(new Error('AI correction returned empty content'), { code: 'CORRECTION_EMPTY' });
  const unfenced = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch (_) {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start < 0 || end <= start) {
      throw Object.assign(new Error('AI correction returned no JSON object'), { code: 'CORRECTION_INVALID_JSON' });
    }
    try {
      return JSON.parse(unfenced.slice(start, end + 1));
    } catch (error) {
      throw Object.assign(new Error('AI correction returned invalid JSON'), { code: 'CORRECTION_INVALID_JSON' });
    }
  }
}

function parseCorrectionResponse(content) {
  const payload = extractJsonObject(content);
  if (!payload || !Array.isArray(payload.segments)) {
    throw Object.assign(new Error('AI correction returned no segments'), { code: 'CORRECTION_INVALID_SHAPE' });
  }
  const paragraphBreaks = Array.isArray(payload.paragraphBreaks)
    ? payload.paragraphBreaks
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0)
      .filter((value, index, list) => list.indexOf(value) === index)
      .sort((a, b) => a - b)
    : [];
  return { segments: payload.segments, paragraphBreaks };
}

// Only correct segments that partition the source verbatim. Keep the original
// separators so an unchanged reply cannot erase a tail or join English words.
function alignCorrectionSegments(text, segments) {
  let cursor = 0;
  const gaps = [];
  for (const segment of segments) {
    const value = String(segment && segment.text || '').trim();
    if (!value) return null;
    const start = cursor;
    while (cursor < text.length && /\s/u.test(text[cursor])) cursor++;
    if (!text.startsWith(value, cursor)) return null;
    gaps.push(text.slice(start, cursor));
    cursor += value.length;
  }
  if (text.slice(cursor).trim()) return null;
  return [...gaps, text.slice(cursor)];
}

// A single character can reverse meaning even below the edit-distance cap.
// Compare in order, retaining decimal/version separators, signs and units.
function protectedFacts(text) {
  return String(text).normalize('NFKC').toLowerCase()
    .replace(/(\d)\s+(?=[%‰年月日天周时分秒个美欧英港元万亿人民币])/gu, '$1')
    .match(/[+\-−]?\d+(?:[.,:/-]\d+)*(?:[%‰]|美元|欧元|英镑|港元|人民币|万元|亿元|元|万|亿|年|个月|月|日|天|周|小时|分钟|秒)?|[零〇一二两三四五六七八九十百千万亿]+|增长|增加|上升|上涨|提高|下降|减少|降低|下跌|下滑|[不没无未勿别非否]|禁止|拒绝|\b(?:no|not|never|without|cannot)\b|n['’]t\b/gu) || [];
}

// Negation count alone misses "do not refund, renew" -> "refund, do not renew".
// Ignore punctuation when comparing offsets so ordinary punctuation still works.
function negationOffsets(text) {
  const core = text.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
  return Array.from(core.matchAll(/[不没无未勿别非否]|禁止|拒绝/gu), match => match.index).join(',');
}

function dropsPhrase(source, candidate) {
  const before = source.replace(/[\s\p{P}]/gu, '');
  const after = candidate.replace(/[\s\p{P}]/gu, '');
  // A missing phrase can be far below 20% of a long segment. Preserve single
  // character typo fixes, but never accept a multi-character contraction.
  return toCodePoints(before).length - toCodePoints(after).length >= 2;
}

function sameCorrectionFacts(before, after) {
  const original = protectedFacts(before);
  const candidate = protectedFacts(after);
  return original.length === candidate.length && original.every((token, i) => token === candidate[i])
    && negationOffsets(before) === negationOffsets(after);
}

// Keep each segment aligned with the input. A bad or over-edited segment falls
// back to its original text instead of failing the whole transcript.
function validateCorrection(batch, payload, options = {}) {
  const maxRatio = Number(options.maxEditRatio) || MAX_EDIT_RATIO;
  const items = Array.isArray(payload && payload.segments) ? payload.segments : [];
  if (items.length !== batch.length) {
    throw Object.assign(new Error('AI correction changed the segment count'), { code: 'CORRECTION_SEGMENT_COUNT' });
  }
  const corrected = [];
  let rejectedCount = 0;
  for (let index = 0; index < batch.length; index += 1) {
    const source = batch[index];
    const item = items[index];
    const id = Number(item && item.id);
    const text = String(item && item.text || '').trim();
    if (id !== source.id || !text) {
      corrected.push({ ...source, text: source.text });
      rejectedCount += 1;
      continue;
    }
    const originalLength = Math.max(1, toCodePoints(source.text).length);
    const ratio = charEditDistance(source.text, text) / originalLength;
    if (ratio > maxRatio || dropsPhrase(source.text, text) || !sameCorrectionFacts(source.text, text)) {
      corrected.push({ ...source, text: source.text });
      rejectedCount += 1;
      continue;
    }
    corrected.push({ ...source, text });
  }
  return { segments: corrected, rejectedCount };
}

function applyCorrectionToSegments(originalSegments, correctedSegments) {
  const correctedById = new Map(correctedSegments.map((segment) => [segment.id, segment.text]));
  return (Array.isArray(originalSegments) ? originalSegments : []).map((segment, index) => ({
    ...segment,
    text: correctedById.get(index) || segment.text,
  }));
}

module.exports = {
  alignCorrectionSegments,
  sameCorrectionFacts,
  MAX_CHARS_PER_BATCH,
  MAX_SEGMENTS_PER_BATCH,
  MAX_EDIT_RATIO,
  SYSTEM_PROMPT,
  charEditDistance,
  normalizeCorrectionSegments,
  buildCorrectionBatches,
  buildCorrectionMessages,
  parseCorrectionResponse,
  validateCorrection,
  applyCorrectionToSegments,
};
