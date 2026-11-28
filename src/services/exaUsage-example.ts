/**
 * Example usage of Exa API integration in StreamPulse
 * 
 * Following the build-with-exa skill guidance:
 * - Only add request fields when explicitly required
 * - Minimal parameter specification
 * - highlights: true by default
 * - No over-specification
 */

import { searchExa, searchExaWithHighlights, searchExaLimited } from './exaSearch';

// Example 1: Basic search (minimal - only query + highlights)
async function exampleBasicSearch() {
  console.log('\\n=== Example 1: Basic Search ===');
  try {
    const results = await searchExa('latest developments in LLMs 2024');
    console.log(`Found ${results.results.length} results`);
    if (results.results[0]) {
      console.log(`Top result: ${results.results[0].title}`);
      console.log(`URL: ${results.results[0].url}`);
    }
  } catch (error) {
    console.error('Search failed:', error);
  }
}

// Example 2: Search with limited results
async function exampleLimitedResults() {
  console.log('\\n=== Example 2: Limited Results ===');
  try {
    const results = await searchExaLimited('YouTube live streaming setup', 5);
    console.log(`Found ${results.results.length} results (limited to 5)`);
    results.results.forEach((r, i) => {
      console.log(`${i + 1}. ${r.title}`);
    });
  } catch (error) {
    console.error('Search failed:', error);
  }
}

// Example 3: Search with highlights and category
async function exampleWithCategory() {
  console.log('\\n=== Example 3: Search with Category ===');
  try {
    // Category only when explicitly requested (e.g., "people" or "company")
    const results = await searchExa('AI conference announcements', {
      category: 'people',
      highlights: true,
    });
    console.log(`Found ${results.results.length} people-related results`);
  } catch (error) {
    console.error('Search failed:', error);
  }
}

// Example 4: Search with published date range
async function exampleWithDateRange() {
  console.log('\\n=== Example 4: Search with Date Range ===');
  try {
    // Only add when task states a bounded window that must be enforced
    const results = await searchExa('climate change research', {
      startPublishedDate: '2024-01-01',
      endPublishedDate: '2024-12-31',
      highlights: true,
    });
    console.log(`Found ${results.results.length} results from 2024`);
  } catch (error) {
    console.error('Search failed:', error);
  }
}

// Example 5: Domain allowlist/blocklist (only when user explicitly requests)
async function exampleWithDomains() {
  console.log('\\n=== Example 5: With Domain Filtering ===');
  try {
    // Only when user explicitly requests hard allowlist/blocklist
    const results = await searchExa('React tutorial', {
      includeDomains: ['react.dev', 'medium.com'],
      highlights: true,
    });
    console.log(`Found ${results.results.length} results from allowed domains`);
  } catch (error) {
    console.error('Search failed:', error);
  }
}

// Run all examples
async function runExamples() {
  await exampleBasicSearch();
  await exampleLimitedResults();
  await exampleWithCategory();
  await exampleWithDateRange();
  await exampleWithDomains();
  console.log('\\n✅ All examples completed');
}

runExamples().catch(console.error);