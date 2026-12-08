import { describe, it, expect } from 'vitest';
import {
  parsePeriod,
  getPeriodLabel,
  parseConventional,
  parseLogRecords,
  splitPatchByFile,
} from '../src/git/report.js';
import { generateReportSystemPrompt, generateReportUserPrompt } from '../src/prompts/report.js';

describe('Git Report Module', () => {
  describe('parsePeriod', () => {
    it('should parse weeks format', () => {
      const result = parsePeriod('4W');
      expect(result.value).toBe(4);
      expect(result.unit).toBe('weeks');
      expect(result.isNow).toBe(false);
    });

    it('should parse days format', () => {
      const result = parsePeriod('3D');
      expect(result.value).toBe(3);
      expect(result.unit).toBe('days');
      expect(result.isNow).toBe(false);
    });

    it('should parse months format', () => {
      const result = parsePeriod('2M');
      expect(result.value).toBe(2);
      expect(result.unit).toBe('months');
      expect(result.isNow).toBe(false);
    });

    it('should parse lowercase format', () => {
      const result = parsePeriod('1w');
      expect(result.value).toBe(1);
      expect(result.unit).toBe('weeks');
    });

    it('should parse NOW', () => {
      const result = parsePeriod('NOW');
      expect(result.isNow).toBe(true);
      expect(result.raw).toBe('NOW');
    });

    it('should parse now (lowercase)', () => {
      const result = parsePeriod('now');
      expect(result.isNow).toBe(true);
    });

    it('should throw for invalid format', () => {
      expect(() => parsePeriod('invalid')).toThrow('Invalid period format');
    });

    it('should throw for empty string', () => {
      expect(() => parsePeriod('')).toThrow('Invalid period format');
    });

    it('should parse date range', () => {
      const result = parsePeriod('28-09-2026:04-10-2026');
      expect(result.since).toBe('2026-09-28');
      expect(result.until).toBe('2026-10-04');
      expect(result.isNow).toBe(false);
    });

    it('should throw for non-existent date', () => {
      expect(() => parsePeriod('31-02-2026:01-03-2026')).toThrow('Invalid date');
    });

    it('should throw when start is after end', () => {
      expect(() => parsePeriod('04-10-2026:28-09-2026')).toThrow('is after end date');
    });
  });

  describe('getPeriodLabel', () => {
    it('should return label for weeks', () => {
      const period = parsePeriod('4W');
      expect(getPeriodLabel(period)).toBe('4 weeks');
    });

    it('should return singular label for 1 week', () => {
      const period = parsePeriod('1W');
      expect(getPeriodLabel(period)).toBe('1 week');
    });

    it('should return label for days', () => {
      const period = parsePeriod('3D');
      expect(getPeriodLabel(period)).toBe('3 days');
    });

    it('should return label for months', () => {
      const period = parsePeriod('2M');
      expect(getPeriodLabel(period)).toBe('2 months');
    });

    it('should return label for date range', () => {
      const period = parsePeriod('28-09-2026:04-10-2026');
      expect(getPeriodLabel(period)).toBe('28-09-2026 to 04-10-2026');
    });

    it('should return "today" for NOW', () => {
      const period = parsePeriod('NOW');
      expect(getPeriodLabel(period)).toBe('today');
    });
  });
});

describe('Report Prompts', () => {
  describe('generateReportSystemPrompt', () => {
    it('should generate prompt in English by default', () => {
      const prompt = generateReportSystemPrompt();
      expect(prompt).toContain('English');
      expect(prompt).toContain('WEEKLY GROUPING');
    });

    it('should generate prompt in Indonesian when specified', () => {
      const prompt = generateReportSystemPrompt('id');
      expect(prompt).toContain('Bahasa Indonesia');
    });

    it('should generate prompt in Japanese when specified', () => {
      const prompt = generateReportSystemPrompt('ja');
      expect(prompt).toContain('Japanese');
    });
  });

  describe('generateReportUserPrompt', () => {
    it('should include period label and git log', () => {
      const prompt = generateReportUserPrompt({
        periodLabel: '4 weeks',
        rawGitLog: '2024-01-01 | feat: add login',
        language: 'en',
      });
      expect(prompt).toContain('4 weeks');
      expect(prompt).toContain('2024-01-01 | feat: add login');
    });
  });
});

describe('Detailed report parsing', () => {
  it('parses conventional commit subjects', () => {
    expect(parseConventional('feat(cli)!: add json')).toEqual({
      type: 'feat',
      scope: 'cli',
      breaking: true,
    });
    expect(parseConventional('fix: bug')).toEqual({ type: 'fix', scope: null, breaking: false });
    expect(parseConventional('random message')).toEqual({
      type: null,
      scope: null,
      breaking: false,
    });
  });

  it('parses log records with numstat and multi-line body', () => {
    const raw =
      '\x1eabc123\x1fabc\x1fJane\x1fj@x.io\x1f2026-12-01T10:00:00+07:00\x1fp1\x1ffeat(git): add x\x1fline1\nline2\n\x1f\n3\t1\tsrc/a.ts\n-\t-\timg.png\n' +
      '\x1edef456\x1fdef\x1fBob\x1fb@x.io\x1f2026-12-02T10:00:00+07:00\x1fp1 p2\x1fMerge branch\x1f\x1f';
    const [a, b] = parseLogRecords(raw);
    expect(a.hash).toBe('abc123');
    expect(a.body).toBe('line1\nline2');
    expect(a.type).toBe('feat');
    expect(a.files).toEqual([
      { path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, binary: false },
      { path: 'img.png', status: 'modified', additions: 0, deletions: 0, binary: true },
    ]);
    expect(a.stats).toEqual({ filesChanged: 2, additions: 3, deletions: 1 });
    expect(b.isMerge).toBe(true);
    expect(b.files).toEqual([]);
  });

  it('splits a patch per file with status and truncation', () => {
    const patch = [
      'diff --git a/new.ts b/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1,3 @@',
      '+a',
      '+b',
      '+c',
      'diff --git a/old.ts b/old.ts',
      'deleted file mode 100644',
      '@@ -1 +0,0 @@',
      '-x',
    ].join('\n');
    const files = splitPatchByFile(patch, 2);
    expect(files.get('new.ts')).toEqual({
      status: 'added',
      snippet: '@@ -0,0 +1,3 @@\n+a',
      truncated: true,
    });
    expect(files.get('old.ts')).toEqual({
      status: 'deleted',
      snippet: '@@ -1 +0,0 @@\n-x',
      truncated: false,
    });
  });
});
