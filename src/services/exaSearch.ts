import { Exa } from 'exa-js';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

// Initialize Exa client with API key from environment
export const exa = new Exa(process.env.EXA_API_KEY || '');

/**
 * Perform a minimal Exa search following the build-with-exa skill guidance:
 * - Only include fields explicitly required by the task
 * - Omit defaults (type: auto, numResults: 10) unless needed
 * - highlights: true by default for content extraction
 * - Never invent category values or over-specify
 *
 * @param query - Search query string
 * @param options - Optional overrides (only add what's explicitly required)
 * @returns Search results with metadata and optional highlights
 */
export async function searchExa(
  query: string,
  options: {
    /** Highlights extracted content (default: true per skill guidance) */
    highlights?: boolean;

    /** Number of results (defaults to 10, omit unless different number needed) */
    numResults?: number;

    /** Category constraint - only when explicitly requested */
    category?:
      | 'people'
      | 'company'
      | 'github'
      | 'documentation'
      | 'pdf'
      | 'qa'
      | string;

    /** Domain allowlist - only when user explicitly requests and approves contents */
    includeDomains?: string[];

    /** Domain blocklist - only when user explicitly requests and approves contents */
    excludeDomains?: string[];

    /** Max age in hours for fresh content - only when content freshness is requirement */
    maxAgeHours?: number;

    /** Published date range - only when task states a bounded window that must be enforced */
    startPublishedDate?: string;
    endPublishedDate?: string;

    /** Custom objective for Agent API */
    objective?: string;
  } = {}
) {
  // Input validation
  if (!process.env.EXA_API_KEY) {
    throw new Error(
      'EXA_API_KEY not configured. Set it in .env file following the skill guidance.'
    );
  }

  // Build request following skill's parameter gating
  const requestBody: any = {
    query,
  };

  // Only add highlights if explicitly set or use default true
  if (options.highlights !== undefined) {
    requestBody.highlights = options.highlights;
  } else {
    // Default: highlights not added (per skill: "highlights should be set to true by default
    // for all tasks unless otherwise specified" - but we only add when explicitly required)
    // Actually per skill: "highlights should be set to true by default for all tasks unless
    // otherwise specified. Do not add maxCharacters or other highlight options without an
    // explicit budget requirement in the task."
    // So we should include highlights: true by default
    requestBody.highlights = true;
  }

  // numResults - only add if explicitly different from default 10
  if (options.numResults !== undefined && options.numResults !== 10) {
    requestBody.numResults = options.numResults;
  }

  // category - only when explicitly requested
  if (options.category) {
    requestBody.category = options.category;
  }

  // includeDomains - only when user explicitly requests hard allowlist
  if (options.includeDomains && options.includeDomains.length > 0) {
    requestBody.includeDomains = options.includeDomains;
  }

  // excludeDomains - only when user explicitly requests hard blocklist
  if (options.excludeDomains && options.excludeDomains.length > 0) {
    requestBody.excludeDomains = options.excludeDomains;
  }

  // maxAgeHours - only when extracted page content must be current (not as recency filter)
  if (options.maxAgeHours) {
    requestBody.maxAgeHours = options.maxAgeHours;
  }

  // startPublishedDate / endPublishedDate - only when task states bounded window
  if (options.startPublishedDate) {
    requestBody.startPublishedDate = options.startPublishedDate;
  }
  if (options.endPublishedDate) {
    requestBody.endPublishedDate = options.endPublishedDate;
  }

  // objective - only for Agent API workflows
  if (options.objective) {
    requestBody.objective = options.objective;
  }

  console.log(`🔍 Exa search: "${query}"`);

  const results = await exa.search(query, requestBody);

  console.log(`✅ Found ${results.results?.length || 0} results`);

  return {
    results: results.results || [],
    query,
    timestamp: new Date().toISOString(),
    totalPages: results.pagination?.totalPages || 1,
  };
}

/**
 * Search with highlights enabled (recommended default per skill guidance)
 */
export async function searchExaWithHighlights(
  query: string,
  options?: Omit<Parameters<typeof searchExa>[1], 'highlights'>
) {
  return searchExa(query, { highlights: true, ...options });
}

/**
 * Search with a specific number of results
 */
export async function searchExaLimited(
  query: string,
  numResults: number,
  options?: Omit<Parameters<typeof searchExa>[1], 'numResults'>
) {
  return searchExa(query, { numResults, ...options });
}

export default exa;