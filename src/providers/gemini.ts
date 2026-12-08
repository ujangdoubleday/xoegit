import { GoogleGenAI } from '@google/genai';
import { AIProvider } from '../types/index.js';
import { GeminiModelName, getModelList } from './models.js';

/**
 * Check if error is a rate limit error (429)
 */
function isRateLimitError(error: unknown): boolean {
  const message = (error as Error)?.message || '';
  return (
    message.includes('429') || message.includes('Too Many Requests') || message.includes('quota')
  );
}

/**
 * Generate content with a specific model using the new Google GenAI SDK
 */
async function tryGenerateWithModel(
  ai: GoogleGenAI,
  modelName: GeminiModelName,
  systemPrompt: string,
  userMessage: string
): Promise<string> {
  const response = await ai.models.generateContent({
    model: modelName,
    contents: userMessage,
    config: {
      systemInstruction: systemPrompt,
    },
  });
  return response.text ?? '';
}

export class GeminiProvider implements AIProvider {
  private apiKey: string;
  private model?: string;

  constructor(apiKey: string, model?: string) {
    this.apiKey = apiKey;
    this.model = model;
  }

  /**
   * Generate content using Gemini with automatic model fallback on rate limit
   */
  async generateContent(systemPrompt: string, userMessage: string): Promise<string> {
    // SDK v3 defaults to the v1 API, which rejects systemInstruction; v1beta supports it
    const ai = new GoogleGenAI({ apiKey: this.apiKey, apiVersion: 'v1beta' });

    // Get ordered list of models to try (configured model first, then fallback)
    const modelsToTry = getModelList('gemini', this.model) as GeminiModelName[];
    const errors: string[] = [];

    // Try each model in order, fallback on rate limit
    for (const modelName of modelsToTry) {
      try {
        const result = await tryGenerateWithModel(ai, modelName, systemPrompt, userMessage);
        return result;
      } catch (error: unknown) {
        if (isRateLimitError(error)) {
          errors.push(`${modelName}: rate limited`);
          // Continue to next model
          continue;
        }
        // Non-rate-limit error, throw immediately
        throw new Error(`Gemini Provider Error: ${(error as Error).message}`, { cause: error });
      }
    }

    // All models exhausted
    throw new Error(
      `All models rate limited. Tried: ${errors.join(', ')}. Please try again later.`
    );
  }
}

/**
 * Generates a commit suggestion using the Google Generative AI SDK (Gemini)
 * Automatically falls back to other models when rate limit is hit
 */
export async function generateCommitSuggestion(
  apiKey: string,
  systemPrompt: string,
  diff: string,
  status: string,
  log: string,
  context: string = ''
): Promise<string> {
  // Parse status to find untracked files
  let untrackedMsg = '';
  try {
    const statusObj = JSON.parse(status);
    if (statusObj.not_added && statusObj.not_added.length > 0) {
      untrackedMsg = `
Untracked Files (New Files):
${statusObj.not_added.join('\n')}

IMPORTANT: The above files are NEW and untracked. You MUST suggest 'git add' for them and include them in commits based on their names/purpose.
`;
    }
  } catch (_e) {
    // metadata parsing failed, just ignore
  }

  // Build context section if provided
  const contextSection = context
    ? `
USER CONTEXT (IMPORTANT - This describes the overall purpose of these changes):
"${context}"

Use this context to determine the appropriate commit type (feat, fix, refactor, chore, etc.) and to write more accurate commit messages.
`
    : '';

  const userMessage = `
${contextSection}
Git Status:
${status}

${untrackedMsg}

Git Log (Last 5 commits):
${log}

Git Diff:
${diff}

Please suggest the git add command and the git commit message.
`;

  const provider = new GeminiProvider(apiKey);
  return provider.generateContent(systemPrompt, userMessage);
}
