import * as cheerio from 'cheerio';
import OpenAI from 'openai';
import pLimit from 'p-limit';
import { PageContext, TranslatorConfig } from '../types';
import { SegmentCache } from '../utils/cache';
import { DEFAULT_MODEL } from '../utils/config';
import { describeLanguage } from '../utils/language';
import { TokenUsage, calculateCost } from '../utils/pricing';
import { hasSourceResidue } from './residue';
import { CompactMarkup, compactMarkup, hasSameMarkup, hasSameMarkupExceptLineBreaks, restoreMarkup } from './markup';

/** 1ページ・1言語ぶんの翻訳で共有する情報 */
interface TranslationJob {
  targetLanguage: string;
  page: PageContext;
  /** テキストごとの種類。訳し方の手がかりとして項目に添える */
  kinds: Map<string, string>;
  /** 小さな問題がある訳のうち、最もよいもの。再試行しても問題のない訳を得られなかったときに使う */
  nearMisses: Map<string, NearMiss>;
  tokensUsed: number;
}

interface NearMiss {
  text: string;
  /** 小さいほどよい */
  penalty: number;
}

const LINE_BREAK_PENALTY = 1;
const RESIDUE_PENALTY = 2;

interface TranslationItem {
  id: number;
  text: string;
}

export interface TranslationOutcome {
  /** マッピングのキーごとの訳文 */
  translations: Record<string, string>;
  /** 再試行しても訳を得られず、原文のままにしたテキスト */
  untranslated: string[];
  /** キャッシュまたは用語集で済み、APIに送らなかった文の数 */
  reusedCount: number;
  tokensUsed: number;
}

const BATCH_SIZE = 15;
const MAX_ATTEMPTS = 3;
const NON_RETRYABLE_STATUS = [400, 401, 403, 404];
const BODY = 'body';

function describeKind(key: string): string {
  if (key.startsWith('__BLOCK_')) return BODY;
  if (key.includes('KEYWORDS')) return 'keywords';
  if (key.includes('DESC__')) return 'page description';
  if (key.includes('SITE_NAME')) return 'site name';
  if (key.startsWith('__ATTR_') || key.includes('_ALT__')) return 'UI label or image description';
  if (key.includes('TITLE__')) return 'page title';
  if (key.startsWith('__JSON_LD_')) return 'structured data';
  return 'text';
}

const RETRY_NOTE = 'Your previous translations of these items were rejected, because a tag was missing or added, '
  + 'or because words of the source language were left in the text. Keep exactly the same tags, '
  + 'and translate or transliterate every word.\n\n';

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

/** テキストごとの種類を決める。同じ文が本文にもあれば、タグを検証できるよう本文として扱う */
export function collectKinds(mapping: Map<string, string>): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const [key, text] of mapping.entries()) {
    const kind = describeKind(key);
    if (kind === BODY || !kinds.has(text)) kinds.set(text, kind);
  }
  return kinds;
}

export interface SourceText extends CompactMarkup {
  original: string;
  kind: string;
}

/** 送信とキャッシュに使う形に変換する。題名や属性値は素のテキストなので、< があってもタグとして扱わない */
export function toSourceText(original: string, kind: string, page: PageContext): SourceText {
  const compact = kind === BODY ? compactMarkup(original, page.placeholders) : { text: original, tags: [] };
  return { original, kind, ...compact };
}

/** これから翻訳する文。同じ文を他のページが送信中なら request に、自分が送るなら resolve に値が入る */
interface PendingText {
  source: SourceText;
  key: string;
  request?: Promise<string | undefined>;
  resolve?: (translation?: string) => void;
}

const isRetryable = (error: any): boolean =>
  !NON_RETRYABLE_STATUS.includes(error?.status) && error?.type !== 'insufficient_quota';

/** 認証・権限・モデル名の誤りや残高切れは、どの文を送っても失敗する */
const isFatal = (error: any): boolean =>
  [401, 403, 404].includes(error?.status) || error?.type === 'insufficient_quota';

const decodeHtml = (html: string): string => cheerio.load(html, null, false).root().text();

/** 出力が上限に達して途中で切れたことを表す */
class TruncatedOutputError extends Error {}

export class Translator {
  private openai: OpenAI;
  private config: TranslatorConfig;
  private usage: TokenUsage = { input: 0, cachedInput: 0, output: 0 };
  private retryBaseMs: number = 1000;
  /** 続けても成功しないエラー。以降のページでは送信せず、同じ理由で失敗させる */
  private fatalError: Error | undefined;
  /** この実行で送った文の訳。並行するページが同じ文を二重に送らず、訳もそろうようにする */
  private readonly requested = new Map<string, Promise<string | undefined>>();

  constructor(config: TranslatorConfig, private readonly cache?: SegmentCache) {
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

  /** 得られた訳だけを、タグを番号にしたままの形で返す。戻り値に無いテキストは翻訳できなかったもの */
  async translateBatch(
    texts: string[],
    job: TranslationJob
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    let isRetryOfRejected = false;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const pending = texts.filter(text => !result.has(text));
      if (pending.length === 0) break;
      if (this.fatalError) throw this.fatalError;

      try {
        const received = await this.requestTranslations(pending, job, isRetryOfRejected);
        received.forEach((translation, text) => result.set(text, translation));
        isRetryOfRejected = true;
      } catch (error: any) {
        if (error instanceof TruncatedOutputError && pending.length > 1) {
          const middle = Math.ceil(pending.length / 2);
          for (const half of [pending.slice(0, middle), pending.slice(middle)]) {
            const part = await this.translateBatch(half, job);
            part.forEach((translation, text) => result.set(text, translation));
          }
          break;
        }

        const message = error instanceof Error ? error.message : 'Unknown error';
        if (attempt === MAX_ATTEMPTS || !isRetryable(error)) {
          const failure = new Error(`Failed to translate: ${message}`);
          if (isFatal(error)) this.fatalError = failure;
          throw failure;
        }
        const waitTime = Math.min(this.retryBaseMs * 2 ** attempt, 10000);
        console.warn(`Translation failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${message}. Retrying in ${waitTime}ms...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }
    }

    for (const text of texts) {
      const nearMiss = job.nearMisses.get(text)?.text;
      if (!result.has(text) && nearMiss) result.set(text, nearMiss);
    }
    return result;
  }

  /** 1回分のAPI呼び出し。idで対応づけ、欠落やタグの過不足がある訳は含めない */
  private async requestTranslations(
    texts: string[],
    job: TranslationJob,
    isRetryOfRejected: boolean
  ): Promise<Map<string, string>> {
    const sources = texts.map(text => toSourceText(text, job.kinds.get(text) ?? BODY, job.page));
    const items = sources.map(({ kind, text }, id) => ({ id, kind, text }));

    const response = await this.openai.chat.completions.create({
      model: this.config.openaiModel || DEFAULT_MODEL,
      messages: [
        { role: 'system', content: this.buildSystemPrompt(job) },
        {
          role: 'user',
          content: `${isRetryOfRejected ? RETRY_NOTE : ''}Translate the "text" of the following ${items.length} items to ${describeLanguage(job.targetLanguage)}:\n${JSON.stringify(items, null, 2)}`,
        },
      ],
      response_format: RESPONSE_FORMAT,
      ...this.modelParams(),
    });

    if (response.usage) {
      this.usage = {
        input: this.usage.input + response.usage.prompt_tokens,
        cachedInput: this.usage.cachedInput + (response.usage.prompt_tokens_details?.cached_tokens ?? 0),
        output: this.usage.output + response.usage.completion_tokens,
      };
      job.tokensUsed += response.usage.total_tokens;
    }

    const choice = response.choices[0];
    if (choice?.finish_reason === 'length') {
      throw new TruncatedOutputError('Output was truncated');
    }
    if (choice?.message?.refusal) {
      throw new Error(`Model refused to translate: ${choice.message.refusal}`);
    }

    const parsed = JSON.parse(choice?.message?.content || '{}') as { translations?: TranslationItem[] };
    const received = parsed.translations ?? [];
    const result = new Map<string, string>();
    for (const { id, text } of received) {
      // 同じidが複数あると、どれが正しい訳か分からない
      if (received.filter(item => item.id === id).length > 1) continue;
      const source = sources[id];
      if (!source || !text) continue;
      const isMarkupExact = source.kind !== BODY || hasSameMarkup(text, source.text);
      if (!isMarkupExact && !hasSameMarkupExceptLineBreaks(text, source.text)) continue;

      const penalty = (isMarkupExact ? 0 : LINE_BREAK_PENALTY)
        + (hasSourceResidue(text, job.targetLanguage) ? RESIDUE_PENALTY : 0);
      if (penalty === 0) {
        result.set(source.original, text);
      } else if (penalty < (job.nearMisses.get(source.original)?.penalty ?? Infinity)) {
        job.nearMisses.set(source.original, { text, penalty });
      }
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

  private buildSystemPrompt(job: TranslationJob): string {
    const target = describeLanguage(job.targetLanguage);
    const sourceLanguage = this.config.sourceLanguage ?? job.page.sourceLanguage;
    const source = sourceLanguage ? `from ${describeLanguage(sourceLanguage)} ` : '';

    return `You are a professional translator localizing a website ${source}into ${target}.

# Style
- Write what a native ${target} copywriter would write for this page, not a word-for-word rendering
- Keep the meaning, facts, numbers and tone of the original. Do not add or omit information
- Use one consistent level of formality and the same term for the same concept throughout
- Each item has a "kind". Keep page titles and UI labels short, and make page titles and descriptions natural for search results

# What to translate
- Translate everything into ${target}, including technical terms that have an established translation
- Keep brand names, product names, code, URLs and email addresses unchanged
- For names of people, places and organizations, use the official or established form in ${target}. If there is none, transliterate names written in a script that ${target} readers cannot read
- Keep short Latin labels written in ALL CAPS as a design element (e.g. "VIOLINIST") unchanged
- The glossary overrides these rules

# Markup
- Items of kind "body" are HTML. Keep every tag exactly as it is, including attributes such as x="0", and put it around the corresponding words. Tags may move when the word order changes, but never add or remove one
- <ph x="0">...</ph> stands for an icon (empty) or protected text such as code. Read its content as part of the sentence, write natural grammar and spacing around it, and keep the element and its content unchanged
- Keep HTML entities such as &amp; and &lt; escaped

# Output
- Return exactly one translation for every item, with the same "id". Never merge or split items
${this.buildGlossaryPrompt(job.targetLanguage)}${this.buildPagePrompt(job.page)}`;
  }

  private async translatePending(items: PendingText[], job: TranslationJob, translated: Map<string, string>): Promise<void> {
    const batches: PendingText[][] = [];
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      batches.push(items.slice(i, i + BATCH_SIZE));
    }

    // Process batches in parallel (up to 5 concurrent API calls)
    const batchLimit = pLimit(5);
    const outcomes = await Promise.allSettled(
      batches.map(batch =>
        batchLimit(async () => {
          let part = new Map<string, string>();
          try {
            part = await this.translateBatch(batch.map(({ source }) => source.original), job);
          } finally {
            for (const { source, key, resolve } of batch) {
              const translation = part.get(source.original);
              if (translation) {
                translated.set(source.original, restoreMarkup(translation, source.tags));
                this.cache?.set(job.targetLanguage, source.kind, source.text, translation, job.page.sourceLanguage);
              } else {
                this.requested.delete(key);
              }
              resolve?.(translation);
            }
          }
        })
      )
    );
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async translateTexts(
    texts: string[],
    targetLanguage: string,
    mapping: Map<string, string>,
    page: PageContext = {}
  ): Promise<TranslationOutcome> {
    const job: TranslationJob = { targetLanguage, page, kinds: collectKinds(mapping), nearMisses: new Map(), tokensUsed: 0 };
    const glossary = this.config.glossary?.[targetLanguage];
    const translated = new Map<string, string>();
    const own: PendingText[] = [];
    const waiting: PendingText[] = [];
    for (const text of new Set(texts)) {
      const source = toSourceText(text, job.kinds.get(text) ?? BODY, page);
      const cached = this.cache?.get(targetLanguage, source.kind, source.text, page.sourceLanguage);
      const known = glossary?.[text] || (cached && restoreMarkup(cached, source.tags));
      if (known) {
        translated.set(text, known);
        continue;
      }
      const key = JSON.stringify([targetLanguage, page.sourceLanguage, source.kind, source.text]);
      const request = this.requested.get(key);
      if (request) {
        waiting.push({ source, key, request });
        continue;
      }
      let resolve: (translation?: string) => void = () => {};
      this.requested.set(key, new Promise(done => { resolve = done; }));
      own.push({ source, key, resolve });
    }

    await this.translatePending(own, job, translated);

    // 他のページが送った文は、その結果を使う。得られなかった分だけ自分で翻訳する
    const failed: PendingText[] = [];
    for (const item of waiting) {
      const translation = await item.request;
      if (translation) translated.set(item.source.original, restoreMarkup(translation, item.source.tags));
      else failed.push(item);
    }
    await this.translatePending(failed, job, translated);

    const sentCount = own.length + failed.length;

    // Map back using original keys
    const translations: Record<string, string> = {};
    const untranslated = new Set<string>();
    for (const [key, originalText] of mapping.entries()) {
      const translation = translated.get(originalText);
      if (!translation) untranslated.add(originalText);
      // 本文と同じ文は本文（HTML）として訳しているので、題名や属性に使うときは素の文字に戻す
      // 原文にタグや実体参照がある場合は、もともとHTMLとして書かれているので変えない（JSON-LDの <br> など）
      const isHtmlForPlainText = describeKind(key) !== BODY && job.kinds.get(originalText) === BODY
        && !/<[a-zA-Z/!]|&#?\w+;/.test(originalText);
      translations[key] = translation && isHtmlForPlainText ? decodeHtml(translation) : translation || originalText;
    }

    return { translations, untranslated: Array.from(untranslated), reusedCount: job.kinds.size - sentCount, tokensUsed: job.tokensUsed };
  }

  private buildGlossaryPrompt(targetLanguage: string): string {
    if (!this.config.glossary || !this.config.glossary[targetLanguage]) {
      return '';
    }

    const glossary = this.config.glossary[targetLanguage];
    const entries = Object.entries(glossary)
      .map(([term, translation]) => `- "${term}" → "${translation}"`)
      .join('\n');

    return `\n# Glossary (always use these translations)\n${entries}\n`;
  }

  private buildPagePrompt(page: PageContext): string {
    const lines = [
      page.title && `Title: ${page.title}`,
      page.description && `Description: ${page.description}`,
    ].filter(Boolean);
    return lines.length > 0 ? `\n# Page being translated (for reference only)\n${lines.join('\n')}\n` : '';
  }

  getTokensUsed(): number {
    return this.usage.input + this.usage.output;
  }

  /** 費用（米ドル）。単価が不明なモデルでは null */
  estimateCost(): number | null {
    return calculateCost(this.config.openaiModel || DEFAULT_MODEL, this.usage);
  }
}
