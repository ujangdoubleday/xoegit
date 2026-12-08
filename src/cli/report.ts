import type { OptionValues } from 'commander';
import ora from 'ora';
import chalk from 'chalk';
import { program } from './program.js';
import { ConfigService } from '../config/index.js';
import { showBanner, showError, showSuccess, showWarning } from '../utils/index.js';
import { createProvider, requiresApiKey } from '../providers/index.js';
import { resolveProviderRuntime } from './providerRuntime.js';
import { runSetupWizard } from './setup.js';
import { isGitRepository } from '../git/index.js';
import {
  parsePeriod,
  getGitLogForReport,
  getPeriodLabel,
  getDetailedCommitsForReport,
} from '../git/report.js';
import { generateReportSystemPrompt, generateReportUserPrompt } from '../prompts/report.js';
import { ProviderName } from '../types/index.js';

/**
 * Report action - generates weekly progress report from git log
 */
export async function reportAction(): Promise<void> {
  const options = program.opts();
  if (options.json || options.aiSummary) {
    return jsonReportAction();
  }

  showBanner();

  try {
    const periodInput = options.report as string;
    const language = (options.lang as string) || 'en';

    // 1. Validate period format
    let period;
    try {
      period = parsePeriod(periodInput);
    } catch (err) {
      showError('Invalid Period', (err as Error).message);
      process.exit(1);
    }

    // 2. Resolve API Key
    let apiKey = options.apiKey as string | undefined;
    const configService = new ConfigService();

    // Resolve provider: an explicit --provider flag (or XOEGIT_PROVIDER env)
    // wins; otherwise fall back to the saved preference (env > config > default)
    // so a previously configured provider+key is reused without re-running setup.
    const providerWasExplicit = program.getOptionValueSource('provider') !== 'default';
    let providerName = providerWasExplicit
      ? (options.provider as ProviderName)
      : await configService.getProvider();

    if (!apiKey && requiresApiKey(providerName)) {
      apiKey = await configService.getApiKey(providerName);
    }

    // No API key yet -> run the interactive setup wizard
    if (requiresApiKey(providerName) && !apiKey) {
      const setup = await runSetupWizard(configService, {
        preselectedProvider: providerWasExplicit ? providerName : undefined,
      });
      providerName = setup.provider;
      apiKey = setup.apiKey;
    }

    // Save provider preference if explicitly set via flag
    if (providerWasExplicit) {
      await configService.saveProvider(providerName);
    }

    // 3. Check if inside a git repository
    const isRepo = await isGitRepository();
    if (!isRepo) {
      showError('Git Error', 'Current directory is not a git repository.');
      process.exit(1);
    }

    // 4. Fetch git log
    const periodLabel = getPeriodLabel(period);
    const scope = period.isNow
      ? 'today'
      : period.since
        ? `from ${periodLabel}`
        : `in the last ${periodLabel}`;

    const spinner = ora({
      text: chalk.gray(`Fetching git log ${scope}...`),
      spinner: 'dots12',
    }).start();

    const rawGitLog = await getGitLogForReport(period);

    if (!rawGitLog || rawGitLog.trim() === '') {
      spinner.stop();
      showWarning(`No commits found ${scope}.`);
      return;
    }

    spinner.text = chalk.gray('Generating report with AI...');

    // 5. Build prompts
    const systemPrompt = generateReportSystemPrompt(language);
    const userPrompt = generateReportUserPrompt({
      periodLabel,
      rawGitLog,
      language,
    });

    // 6. Call AI provider
    try {
      const { model, baseUrl } = await resolveProviderRuntime(configService, providerName, options);

      const provider = createProvider(providerName, {
        apiKey,
        model,
        baseUrl,
      });

      const report = await provider.generateContent(systemPrompt, userPrompt);
      spinner.stop();

      showSuccess('Report generated!');
      console.log('');
      console.log(report);
    } catch (error: unknown) {
      spinner.stop();
      showError('Report Generation Failed', (error as Error).message);
    }
  } catch (error: unknown) {
    showError('Unexpected Error', (error as Error).message);
    process.exit(1);
  }
}

/**
 * Print a JSON error to stderr and exit, keeping stdout clean for piping
 */
function failJson(title: string, message: string): never {
  console.error(JSON.stringify({ error: title, message }));
  process.exit(1);
}

/**
 * JSON report action (--json / --ai-summary). Writes only JSON to stdout so the
 * output can be piped to jq or a file; no banner, spinner, or setup wizard.
 */
async function jsonReportAction(): Promise<void> {
  const options = program.opts();
  const language = (options.lang as string) || 'en';

  let period;
  try {
    period = parsePeriod(options.report as string);
  } catch (err) {
    failJson('Invalid Period', (err as Error).message);
  }

  if (!(await isGitRepository())) {
    failJson('Git Error', 'Current directory is not a git repository.');
  }

  // ora writes to stderr and auto-disables when not a TTY, so stdout stays pure JSON
  const spinner = ora({
    text: chalk.gray('Collecting commit details...'),
    spinner: 'dots12',
  }).start();

  try {
    const periodLabel = getPeriodLabel(period);
    const commits = await getDetailedCommitsForReport(period);

    const byType: Record<string, number> = {};
    const authors = new Map<string, { name: string; email: string; commits: number }>();
    for (const c of commits) {
      const type = c.type ?? 'other';
      byType[type] = (byType[type] ?? 0) + 1;
      const author = authors.get(c.author.email) ?? { ...c.author, commits: 0 };
      author.commits++;
      authors.set(c.author.email, author);
    }

    const result: Record<string, unknown> = {
      period: {
        raw: period.raw,
        label: periodLabel,
        since: period.since ?? null,
        until: period.until ?? null,
      },
      generatedAt: new Date().toISOString(),
      summary: {
        totalCommits: commits.length,
        filesChanged: new Set(commits.flatMap((c) => c.files.map((f) => f.path))).size,
        additions: commits.reduce((s, c) => s + c.stats.additions, 0),
        deletions: commits.reduce((s, c) => s + c.stats.deletions, 0),
        byType,
        authors: [...authors.values()],
      },
      commits,
    };

    if (options.aiSummary && commits.length > 0) {
      spinner.text = chalk.gray(`Generating AI summary for ${commits.length} commits...`);
      result.aiSummary = await generateAiSummary(options, periodLabel, period, language);
    }

    spinner.stop();
    console.log(JSON.stringify(result, null, 2));
  } catch (error: unknown) {
    spinner.stop();
    failJson('Report Generation Failed', (error as Error).message);
  }
}

/**
 * Run the existing Markdown report prompt and return its text for the aiSummary field
 */
async function generateAiSummary(
  options: OptionValues,
  periodLabel: string,
  period: ReturnType<typeof parsePeriod>,
  language: string
): Promise<string> {
  const configService = new ConfigService();
  const providerWasExplicit = program.getOptionValueSource('provider') !== 'default';
  const providerName = providerWasExplicit
    ? (options.provider as ProviderName)
    : await configService.getProvider();

  let apiKey = options.apiKey as string | undefined;
  if (!apiKey && requiresApiKey(providerName)) {
    apiKey = await configService.getApiKey(providerName);
  }
  if (requiresApiKey(providerName) && !apiKey) {
    throw new Error(
      `No API key for ${providerName}. Run "xoegit --report ${period.raw}" once to set it up, or pass --api-key.`
    );
  }

  const rawGitLog = await getGitLogForReport(period);
  const { model, baseUrl } = await resolveProviderRuntime(configService, providerName, options);
  const provider = createProvider(providerName, { apiKey, model, baseUrl });
  return provider.generateContent(
    generateReportSystemPrompt(language),
    generateReportUserPrompt({ periodLabel, rawGitLog, language })
  );
}
