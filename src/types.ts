export interface TranslatorConfig {
  sourceDir: string;
  outputDir: string;
  sourceLanguage?: string;
  targetLanguages: string[];
  openaiApiKey?: string;
  openaiModel?: string;
  glossary?: Record<string, Record<string, string>>;
  ignorePaths?: string[];
  cache?: {
    enabled?: boolean;
    directory?: string;
  };
  parallel?: {
    limit?: number;
  };
  seo?: {
    injectHreflang?: boolean;
    localizeMetaTags?: boolean;
    baseUrl?: string;
  };
  safety?: {
    preserveCodeBlocks?: boolean;
    preserveScripts?: boolean;
    preserveStyles?: boolean;
  };
}

/** 訳語を選ぶ手がかりとしてAIに伝えるページの情報 */
export interface PageContext {
  title?: string;
  description?: string;
  /** ページから判定した原文の言語。設定の sourceLanguage があれば、そちらを優先する */
  sourceLanguage?: string;
  /** 保護したコードなどの中の文字（プレースホルダー → 文字） */
  placeholders?: ReadonlyMap<string, string>;
}

export interface FileTranslationResult {
  source: string;
  target: string;
  language: string;
  success: boolean;
  error?: string;
  tokensUsed?: number;
  untranslatedCount?: number;
  reusedCount?: number;
}

export interface TranslationStats {
  totalFiles: number;
  successfulFiles: number;
  failedFiles: number;
  totalTokens: number;
  estimatedCost: number | null;
  duration: number;
}

export interface HtmlElement {
  type: 'text' | 'element' | 'skip';
  content: string;
  attributes?: Record<string, string>;
  children?: HtmlElement[];
}