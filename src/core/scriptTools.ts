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
      // Count visual reading units (CJK = 1 unit, English word = ~2 units)
      const visualLen = countVisualUnits(clause);
      if (visualLen <= maxUnitsPerLine) {
        outputLines.push(clause);
      } else {
        // Soft-wrap overly long clauses at spaces or natural CJK chunk boundaries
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

function countVisualUnits(s: string): number {
  let units = 0;
  for (const ch of s) {
    units += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.55;
  }
  return units;
}

function wrapLongClause(clause: string, maxUnits: number): string[] {
  const result: string[] = [];
  // Tokenize into CJK chars or English words/spaces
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
