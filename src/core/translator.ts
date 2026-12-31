import OpenAI from 'openai';
import pLimit from 'p-limit';
import { TranslatorConfig } from '../types';
import { DEFAULT_MODEL } from '../utils/config';
import { describeLanguage } from '../utils/language';

interface TranslationContext {
  isTitle?: boolean;
  isMeta?: boolean;
  isHtmlBlock?: boolean;
}

interface TranslationItem {
  id: number;
  text: string;
}

export interface TranslationOutcome {
  /** マッピングのキーごとの訳文 */
  translations: Record<string, string>;
  /** 再試行しても訳を得られず、原文のままにしたテキスト */
  untranslated: string[];
}

const BATCH_SIZE = 15;
const MAX_ATTEMPTS = 3;
const NON_RETRYABLE_STATUS = [400, 401, 403, 404];
const PLACEHOLDER_PATTERN = /<!--__SKIP_PLACEHOLDER_\d+__-->/g;

const RESPONSE_FORMAT = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'translations',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        translations: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'integer' }, text: { type: 'string' } },
            required: ['id', 'text'],
            additionalProperties: false,
          },
        },
      },
      required: ['translations'],
      additionalProperties: false,
    },
  },
};

/** 出力が上限に達して途中で切れたことを表す */
class TruncatedOutputError extends Error {}

const placeholdersOf = (text: string): string =>
  (text.match(PLACEHOLDER_PATTERN) ?? []).sort().join();

export class Translator {
  private openai: OpenAI;
  private config: TranslatorConfig;
  private tokensUsed: number = 0;
  private retryBaseMs: number = 1000;

  constructor(config: TranslatorConfig) {
    this.config = config;

    if (!config.openaiApiKey) {
      throw new Error('OpenAI API key is required. Set it in config or OPENAI_API_KEY environment variable.');
    }

    this.openai = new OpenAI({
      apiKey: config.openaiApiKey,
      timeout: 120000, // 120 second timeout per request
      maxRetries: 0, // retries are handled in translateBatch
    });
  }

  /** 得られた訳だけを返す。戻り値に無いテキストは翻訳できなかったもの */
  async translateBatch(
    texts: string[],
    targetLanguage: string,
    context?: TranslationContext
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const pending = texts.filter(text => !result.has(text));
      if (pending.length === 0) break;

      try {
        const received = await this.requestTranslations(pending, targetLanguage, context);
        received.forEach((translation, text) => result.set(text, translation));
      } catch (error: any) {
        if (error instanceof TruncatedOutputError && pending.length > 1) {
          const middle = Math.ceil(pending.length / 2);
          for (const half of [pending.slice(0, middle), pending.slice(middle)]) {
            const part = await this.translateBatch(half, targetLanguage, context);
            part.forEach((translation, text) => result.set(text, translation));
          }
          break;
        }

        const message = error instanceof Error ? error.message : 'Unknown error';
        if (attempt === MAX_ATTEMPTS || NON_RETRYABLE_STATUS.includes(error?.status)) {
          throw new Error(`Failed to translate: ${message}`);
        }
        const waitTime = Math.min(this.retryBaseMs * 2 ** attempt, 10000);
        console.warn(`Translation failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${message}. Retrying in ${waitTime}ms...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }
    }

    return result;
  }

  /** 1回分のAPI呼び出し。idで対応づけ、欠落や保護部分の破損がある訳は含めない */
  private async requestTranslations(
    texts: string[],
    targetLanguage: string,
    context?: TranslationContext
  ): Promise<Map<string, string>> {
    const items: TranslationItem[] = texts.map((text, id) => ({ id, text }));

    const response = await this.openai.chat.completions.create({
      model: this.config.openaiModel || DEFAULT_MODEL,
      messages: [
        { role: 'system', content: this.buildSystemPrompt(targetLanguage, context) },
        {
          role: 'user',
          content: `Translate the "text" of the following ${items.length} items to ${describeLanguage(targetLanguage)}:\n${JSON.stringify(items, null, 2)}`,
        },
      ],
      response_format: RESPONSE_FORMAT,
      ...this.modelParams(),
    });

    if (response.usage) {
      this.tokensUsed += response.usage.total_tokens;
    }

    const choice = response.choices[0];
    if (choice?.finish_reason === 'length') {
      throw new TruncatedOutputError('Output was truncated');
    }
    if (choice?.message?.refusal) {
      throw new Error(`Model refused to translate: ${choice.message.refusal}`);
    }

    const parsed = JSON.parse(choice?.message?.content || '{}') as { translations?: TranslationItem[] };
    const result = new Map<string, string>();
    for (const { id, text } of parsed.translations ?? []) {
      const original = texts[id];
      if (original === undefined || !text) continue;
      if (placeholdersOf(text) !== placeholdersOf(original)) continue;
      result.set(original, text);
    }
    return result;
  }

  /** GPT-4系までは temperature、以降の推論モデルは reasoning_effort を使う */
  private modelParams() {
    const isLegacy = /^gpt-(3|4)/.test(this.config.openaiModel || DEFAULT_MODEL);
    return isLegacy
      ? { temperature: 0.3, max_completion_tokens: 16000 }
      : { reasoning_effort: 'low' as const, max_completion_tokens: 32000 };
  }

  private buildSystemPrompt(targetLanguage: string, context?: TranslationContext): string {
    const target = describeLanguage(targetLanguage);
    const source = this.config.sourceLanguage
      ? `The source language is ${describeLanguage(this.config.sourceLanguage)}.\n`
      : '';

    return `You are a professional translator specializing in website localization.
${source}${this.buildContextPrompt(context)}
${this.buildGlossaryPrompt(targetLanguage)}
Critical Rules:
1. Input texts may contain HTML tags (e.g., <a>, <b>, <strong>, <em>, <span>, <br>, etc.)
2. NEVER modify HTML tag structure, tag names, or attributes - ONLY translate text content
3. Preserve all HTML tags EXACTLY as they appear in the input
4. Translate text inside and between HTML tags while keeping the tags completely intact
5. Example: "<a href='/login'>Login here</a>" → "<a href='/login'>ここでログイン</a>"
6. Example: "Click <b>here</b> to continue." → "続けるには<b>こちら</b>をクリックしてください。"
7. Maintain the original tone and style of the content
8. Do NOT translate the following — leave them exactly as-is:
   - Proper nouns: person names, place names, organization names
   - Brand names and product names
   - Words written in ALL CAPS that function as labels, titles, or identifiers (e.g. "VIOLINIST", "ARTIST", "PRODUCER")
   - Technical terms, job titles used as identifiers, and terms that appear to be used as category labels rather than common words
   - Any term explicitly listed in the glossary with the same value as the original
9. For SEO elements (titles, meta descriptions), optimize for the target language's search patterns
10. Preserve any HTML entities or special characters exactly as they appear
11. Keep translations natural and culturally appropriate for ${target}
12. ALWAYS translate all source language text into ${target}. Never leave untranslated text in the output — unless the term is explicitly in the glossary with the same value as the original.
13. Comments like <!--__SKIP_PLACEHOLDER_0__--> stand for icons or code. Keep every one of them unchanged, at the matching position in the translation
14. Return exactly one translation for every input item, with the same "id" as the input. Never merge or split items`;
  }

  async translateTexts(
    texts: string[],
    targetLanguage: string,
    mapping: Map<string, string>
  ): Promise<TranslationOutcome> {
    const uniqueTexts = Array.from(new Set(texts));
    const translated = new Map<string, string>();

    const batches: string[][] = [];
    for (let i = 0; i < uniqueTexts.length; i += BATCH_SIZE) {
      batches.push(uniqueTexts.slice(i, i + BATCH_SIZE));
    }

    // Process batches in parallel (up to 5 concurrent API calls)
    const batchLimit = pLimit(5);
    await Promise.all(
      batches.map((batch) =>
        batchLimit(async () => {
          // Determine context based on keys
          const context: TranslationContext = {};
          for (const [key, value] of mapping.entries()) {
            if (batch.includes(value)) {
              if (key === '__TITLE__') context.isTitle = true;
              if (key.startsWith('__META_')) context.isMeta = true;
              if (key.startsWith('__BLOCK_')) context.isHtmlBlock = true;
            }
          }

          const part = await this.translateBatch(batch, targetLanguage, context);
          part.forEach((translation, text) => translated.set(text, translation));
        })
      )
    );

    // Map back using original keys
    // Apply glossary overrides directly for exact matches
    const glossary = this.config.glossary?.[targetLanguage];
    const translations: Record<string, string> = {};
    const untranslated = new Set<string>();
    for (const [key, originalText] of mapping.entries()) {
      const translation = glossary?.[originalText] || translated.get(originalText);
      if (!translation) untranslated.add(originalText);
      translations[key] = translation || originalText;
    }

    return { translations, untranslated: Array.from(untranslated) };
  }

  private buildGlossaryPrompt(targetLanguage: string): string {
    if (!this.config.glossary || !this.config.glossary[targetLanguage]) {
      return '';
    }

    const glossary = this.config.glossary[targetLanguage];
    const entries = Object.entries(glossary)
      .map(([term, translation]) => `- "${term}" → "${translation}"`)
      .join('\n');

    return `\nGlossary (use these translations consistently):\n${entries}\n`;
  }

  private buildContextPrompt(context?: TranslationContext): string {
    if (!context) return '';

    if (context.isTitle) {
      return 'You are translating a page title. Keep it concise and SEO-friendly.';
    }

    if (context.isMeta) {
      return 'You are translating meta descriptions. Optimize for search engines while maintaining the message.';
    }

    if (context.isHtmlBlock) {
      return 'You are translating HTML content blocks that may contain inline tags (<a>, <b>, <strong>, etc.). Preserve all HTML structure.';
    }

    return '';
  }

  getTokensUsed(): number {
    return this.tokensUsed;
  }

  estimateCost(): number {
    // Rough estimation based on GPT-4 mini pricing
    const costPer1kTokens = 0.00015; // $0.15 per 1M tokens
    return (this.tokensUsed / 1000) * costPer1kTokens;
  }
}
