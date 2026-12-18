/**
 * Local zero-API rule-based natural breath-cut formatter for Chinese & English scripts.
 * Splits dense paragraphs into short, rhythmic 10–18 char teleprompter lines.
 */
export function localBreathCut(rawText: string, maxUnitsPerLine = 16): string {
  const paragraphs = rawText
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const outputLines: string[] = [];

  for (const para of paragraphs) {
    // Keep slide headers untouched
    if (para.startsWith("---") && para.endsWith("---")) {
      outputLines.push(para);
      continue;
    }

    // First split by natural Chinese & English punctuation pauses
    const rawClauses = para
      .split(/(?<=[。！？；，、,.!?;:：])/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    for (const clause of rawClauses) {
      const visualLen = countVisualUnits(clause);
      if (visualLen <= maxUnitsPerLine) {
        outputLines.push(clause);
      } else {
        outputLines.push(...wrapLongClause(clause, maxUnitsPerLine));
      }
    }
    outputLines.push(""); // blank breath line between paragraphs
  }

  while (outputLines.length > 0 && outputLines[outputLines.length - 1] === "") {
    outputLines.pop();
  }
  return outputLines.join("\n");
}

/**
 * Tokenize a single teleprompter line into clickable visual units for manual click-to-split:
 * each CJK char / punctuation is 1 unit; contiguous ASCII words + trailing spaces stay together.
 */
export function tokenizeForManualSplit(line: string): string[] {
  const matches = line.match(/[\u4e00-\u9fff]|[A-Za-z0-9_'-]+\s*|[^\s\u4e00-\u9fffA-Za-z0-9_'-]\s*|\s+/g);
  return matches ?? (line ? [line] : []);
}

/**
 * Split `lines[lineIdx]` right after `tokenIdx` (0-based), creating two clean trimmed lines.
 */
export function splitLineAtToken(
  lines: string[],
  lineIdx: number,
  tokenIdx: number
): string[] {
  if (lineIdx < 0 || lineIdx >= lines.length) return lines;
  const tokens = tokenizeForManualSplit(lines[lineIdx]);
  if (tokenIdx < 0 || tokenIdx >= tokens.length - 1) return lines;

  const left = tokens
    .slice(0, tokenIdx + 1)
    .join("")
    .trimEnd();
  const right = tokens
    .slice(tokenIdx + 1)
    .join("")
    .trimStart();
  if (!left || !right) return lines;

  const next = [...lines];
  next.splice(lineIdx, 1, left, right);
  return next;
}

/**
 * Merge `lines[lineIdx]` back into the previous line (`lineIdx - 1`).
 * If the previous line is blank (breath gap), removes the blank line first.
 */
export function mergeLineWithPrev(lines: string[], lineIdx: number): string[] {
  if (lineIdx <= 0 || lineIdx >= lines.length) return lines;
  const prev = lines[lineIdx - 1];
  const curr = lines[lineIdx];
  const next = [...lines];

  if (!prev.trim()) {
    next.splice(lineIdx - 1, 1);
    return next;
  }
  if (!curr.trim()) {
    next.splice(lineIdx, 1);
    return next;
  }

  const needsSpace =
    /[A-Za-z0-9]$/.test(prev.trimEnd()) && /^[A-Za-z0-9]/.test(curr.trimStart());
  const joined = `${prev.trimEnd()}${needsSpace ? " " : ""}${curr.trimStart()}`;
  next.splice(lineIdx - 1, 2, joined);
  return next;
}

/**
 * Toggle a blank breath-pause line immediately after `lineIdx`.
 */
export function toggleBreathGapAfter(lines: string[], lineIdx: number): string[] {
  if (lineIdx < 0 || lineIdx >= lines.length) return lines;
  const next = [...lines];
  if (lineIdx + 1 < next.length && next[lineIdx + 1].trim() === "") {
    next.splice(lineIdx + 1, 1);
  } else {
    next.splice(lineIdx + 1, 0, "");
  }
  return next;
}

function countVisualUnits(s: string): number {
  let units = 0;
  for (const ch of s) {
    units += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.55;
  }
  return units;
}

function wrapLongClause(clause: string, maxUnits: number): string[] {
  const result: string[] = [];
  const tokens = clause.match(/[\u4e00-\u9fff]|[^\u4e00-\u9fff\s]+|\s+/g) ?? [clause];
  let current = "";
  let currentUnits = 0;

  for (const tok of tokens) {
    const u = countVisualUnits(tok);
    if (current.trim().length > 0 && currentUnits + u > maxUnits) {
      result.push(current.trim());
      current = tok.trimStart();
      currentUnits = countVisualUnits(current);
    } else {
      current += tok;
      currentUnits += u;
    }
  }
  if (current.trim().length > 0) {
    result.push(current.trim());
  }
  return result;
}
