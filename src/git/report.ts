import { simpleGit, SimpleGit } from 'simple-git';

const git: SimpleGit = simpleGit();

export interface ReportPeriod {
  value: number;
  unit: 'weeks' | 'days' | 'months';
  raw: string;
  isNow: boolean;
  /** Date range bounds (YYYY-MM-DD), set only for DD-MM-YYYY:DD-MM-YYYY input */
  since?: string;
  until?: string;
}

/**
 * Convert DD-MM-YYYY to YYYY-MM-DD, throwing if the date does not exist
 */
function toIsoDate(dmy: string): string {
  const [d, m, y] = dmy.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new Error(`Invalid date: "${dmy}".`);
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Parse period string like NOW, 4W, 3D, 2M or DD-MM-YYYY:DD-MM-YYYY into structured object
 */
export function parsePeriod(period: string): ReportPeriod {
  const trimmed = period.trim();

  if (trimmed.toUpperCase() === 'NOW') {
    return { value: 0, unit: 'days', raw: trimmed, isNow: true };
  }

  const range = trimmed.match(/^(\d{2}-\d{2}-\d{4}):(\d{2}-\d{2}-\d{4})$/);
  if (range) {
    const since = toIsoDate(range[1]);
    const until = toIsoDate(range[2]);
    if (since > until) {
      throw new Error(`Start date "${range[1]}" is after end date "${range[2]}".`);
    }
    return { value: 0, unit: 'days', raw: trimmed, isNow: false, since, until };
  }

  const match = trimmed.match(/^(\d+)([WDM])$/i);
  if (!match) {
    throw new Error(
      `Invalid period format: "${period}". Use format like NOW (today), 4W (weeks), 3D (days), 2M (months), or DD-MM-YYYY:DD-MM-YYYY (date range).`
    );
  }

  const value = parseInt(match[1], 10);
  const unitRaw = match[2].toUpperCase();

  let unit: 'weeks' | 'days' | 'months';
  switch (unitRaw) {
    case 'W':
      unit = 'weeks';
      break;
    case 'D':
      unit = 'days';
      break;
    case 'M':
      unit = 'months';
      break;
    default:
      throw new Error(`Unknown period unit: ${unitRaw}`);
  }

  return { value, unit, raw: trimmed, isNow: false };
}

/**
 * Get human-readable label for a period
 */
export function getPeriodLabel(period: ReportPeriod): string {
  if (period.isNow) {
    return 'today';
  }

  if (period.since && period.until) {
    const [from, to] = period.raw.split(':');
    return `${from} to ${to}`;
  }

  const unitMap: Record<string, string> = {
    weeks: 'week',
    days: 'day',
    months: 'month',
  };

  const unitLabel = unitMap[period.unit];
  return `${period.value} ${unitLabel}${period.value > 1 ? 's' : ''}`;
}

/**
 * Get git log for report generation
 */
export async function getGitLogForReport(period: ReportPeriod): Promise<string> {
  const result = await git.raw([
    'log',
    ...getRangeArgs(period),
    '--pretty=format:%ad | %s',
    '--date=short',
  ]);

  return result?.trim() || '';
}

function getRangeArgs(period: ReportPeriod): string[] {
  return period.since && period.until
    ? [`--since=${period.since} 00:00:00`, `--until=${period.until} 23:59:59`]
    : [`--since=${period.isNow ? 'midnight' : `${period.value} ${period.unit} ago`}`];
}

export interface ReportFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  binary: boolean;
  snippet?: string;
  truncated?: boolean;
}

export interface ReportCommit {
  hash: string;
  shortHash: string;
  author: { name: string; email: string };
  date: string;
  subject: string;
  body: string;
  type: string | null;
  scope: string | null;
  breaking: boolean;
  isMerge: boolean;
  files: ReportFile[];
  stats: { filesChanged: number; additions: number; deletions: number };
}

export const SNIPPET_MAX_LINES = 40;

/**
 * Parse a Conventional Commit subject like "feat(cli)!: add x"
 */
export function parseConventional(subject: string): {
  type: string | null;
  scope: string | null;
  breaking: boolean;
} {
  const m = subject.match(/^(\w+)(?:\(([^)]*)\))?(!)?:\s/);
  return m
    ? { type: m[1].toLowerCase(), scope: m[2] || null, breaking: !!m[3] }
    : { type: null, scope: null, breaking: false };
}

// Fields separated by \x1f, commits by \x1e; numstat lines follow the last \x1f
const LOG_FORMAT = '%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1f';

/**
 * Parse output of `git log --pretty=format:LOG_FORMAT --numstat --no-renames`
 */
export function parseLogRecords(raw: string): ReportCommit[] {
  return raw
    .split('\x1e')
    .filter((r) => r.trim())
    .map((record) => {
      const [hash, shortHash, name, email, date, parents, subject, body, numstat = ''] =
        record.split('\x1f');
      const files: ReportFile[] = numstat
        .split('\n')
        .filter((l) => l.trim())
        .map((line) => {
          const [add, del, ...pathParts] = line.split('\t');
          const binary = add === '-';
          return {
            path: pathParts.join('\t'),
            status: 'modified' as const,
            additions: binary ? 0 : Number(add),
            deletions: binary ? 0 : Number(del),
            binary,
          };
        });
      return {
        hash,
        shortHash,
        author: { name, email },
        date,
        subject,
        body: body.trim(),
        ...parseConventional(subject),
        isMerge: parents.trim().split(' ').length > 1,
        files,
        stats: {
          filesChanged: files.length,
          additions: files.reduce((s, f) => s + f.additions, 0),
          deletions: files.reduce((s, f) => s + f.deletions, 0),
        },
      };
    });
}

type PatchInfo = { status: ReportFile['status']; snippet: string; truncated: boolean };

/**
 * Split a unified patch into per-file snippets (keyed by new path, or old path for deletions)
 */
export function splitPatchByFile(
  patch: string,
  maxLines = SNIPPET_MAX_LINES
): Map<string, PatchInfo> {
  const result = new Map<string, PatchInfo>();
  for (const chunk of patch.split(/^(?=diff --git )/m)) {
    const header = chunk.match(/^diff --git a\/(.+) b\/(.+)$/m);
    if (!header) continue;
    const status = /^new file mode/m.test(chunk)
      ? 'added'
      : /^deleted file mode/m.test(chunk)
        ? 'deleted'
        : 'modified';
    const hunkStart = chunk.search(/^@@/m);
    const lines = hunkStart === -1 ? [] : chunk.slice(hunkStart).trimEnd().split('\n');
    result.set(status === 'deleted' ? header[1] : header[2], {
      status,
      snippet: lines.slice(0, maxLines).join('\n'),
      truncated: lines.length > maxLines,
    });
  }
  return result;
}

/**
 * Get detailed commit data (metadata, per-file stats, truncated diff snippets) for --json reports
 */
export async function getDetailedCommitsForReport(period: ReportPeriod): Promise<ReportCommit[]> {
  const raw = await git.raw([
    'log',
    ...getRangeArgs(period),
    `--pretty=format:${LOG_FORMAT}`,
    '--numstat',
    '--no-renames',
  ]);
  const commits = parseLogRecords(raw);

  // ponytail: one `git show` per commit; batch into a single `git log -p` if long ranges get slow
  for (const commit of commits) {
    if (commit.isMerge || commit.files.length === 0) continue;
    const patch = await git.raw(['show', commit.hash, '--format=', '--patch', '--no-renames']);
    const byFile = splitPatchByFile(patch);
    for (const file of commit.files) {
      const info = byFile.get(file.path);
      if (!info) continue;
      file.status = info.status;
      if (!file.binary) {
        file.snippet = info.snippet;
        file.truncated = info.truncated;
      }
    }
  }
  return commits;
}
