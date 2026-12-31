import * as crypto from 'crypto';
import { renameSync } from 'fs';
import * as fs from 'fs-extra';
import * as path from 'path';
import { TranslatorConfig } from '../types';
import { hasSourceResidue } from '../core/residue';
import { DEFAULT_MODEL } from './config';

// プロンプトを変えて訳が変わるときに上げる
const CACHE_VERSION = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_UNUSED_DAYS = 90;
// 0.1.x がページ単位で保存していたファイル
const LEGACY_FILE_PATTERN = /^[0-9a-f]{32}\.json$/;

interface CachedSegment {
  text: string;
  /** 最後に使った日（1970-01-01からの日数） */
  usedOn: number;
  /** 訳し直しても原文の文字が残ったため、承知のうえで採用した訳 */
  residueAccepted?: boolean;
}

/**
 * 文単位の翻訳キャッシュ。同じ文であればページが違っても、ページの他の部分が変わっても再利用する。
 * 言語ごとに1ファイル（segments-{言語}.json）へ保存する。
 */
export class SegmentCache {
  private readonly directory: string;
  private readonly enabled: boolean;
  private readonly today: number;
  private readonly segments = new Map<string, Map<string, CachedSegment>>();
  private readonly changedLanguages = new Set<string>();

  constructor(private readonly config: TranslatorConfig, now: number = Date.now()) {
    this.directory = config.cache?.directory || '.translator-cache';
    this.enabled = config.cache?.enabled !== false;
    this.today = Math.floor(now / DAY_MS);
  }

  initialize(): void {
    if (!this.enabled) return;
    fs.ensureDirSync(this.directory);
    for (const file of fs.readdirSync(this.directory)) {
      if (LEGACY_FILE_PATTERN.test(file)) fs.removeSync(path.join(this.directory, file));
    }
  }

  clear(): void {
    if (this.enabled && fs.pathExistsSync(this.directory)) {
      fs.emptyDirSync(this.directory);
    }
    this.segments.clear();
    this.changedLanguages.clear();
  }

  get(language: string, kind: string, text: string, sourceLanguage?: string): string | undefined {
    if (!this.enabled) return undefined;
    const segments = this.load(language);
    const key = this.createKey(language, kind, text, sourceLanguage);
    const segment = segments.get(key);
    if (!segment) return undefined;
    // 混入の検査がなかった版（0.3.0）で保存した訳は、一度だけ訳し直す
    if (!segment.residueAccepted && hasSourceResidue(segment.text, language)) return undefined;
    if (segment.usedOn !== this.today) {
      segments.set(key, { ...segment, usedOn: this.today });
      this.changedLanguages.add(language);
    }
    return segment.text;
  }

  set(language: string, kind: string, text: string, translation: string, sourceLanguage?: string): void {
    if (!this.enabled) return;
    this.load(language).set(this.createKey(language, kind, text, sourceLanguage), {
      text: translation,
      usedOn: this.today,
      ...(hasSourceResidue(translation, language) ? { residueAccepted: true } : {}),
    });
    this.changedLanguages.add(language);
  }

  /** 途中で中断しても壊れたファイルが残らないよう、書き終えてから差し替える */
  save(): void {
    for (const language of this.changedLanguages) {
      const recent = Array.from(this.load(language))
        .filter(([, segment]) => this.today - segment.usedOn <= MAX_UNUSED_DAYS);
      const file = this.getFilePath(language);
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        fs.writeJsonSync(temporary, Object.fromEntries(recent));
        // fs-extra の moveSync は既存のファイルを先に消すため、一度に差し替わる rename を使う
        renameSync(temporary, file);
      } catch (error) {
        fs.removeSync(temporary);
        console.warn(`Cache write error for ${language}: ${error}`);
      }
    }
    this.changedLanguages.clear();
  }

  private load(language: string): Map<string, CachedSegment> {
    const loaded = this.segments.get(language);
    if (loaded) return loaded;

    let segments = new Map<string, CachedSegment>();
    const file = this.getFilePath(language);
    try {
      if (fs.pathExistsSync(file)) {
        segments = new Map(Object.entries(fs.readJsonSync(file) as Record<string, CachedSegment>));
      }
    } catch (error) {
      console.warn(`Cache read error for ${language}, starting with an empty cache: ${error}`);
    }
    this.segments.set(language, segments);
    return segments;
  }

  private getFilePath(language: string): string {
    return path.join(this.directory, `segments-${language}.json`);
  }

  /** 訳に影響する条件をまとめたキー。用語集は、文に含まれる用語だけを対象にする */
  private createKey(language: string, kind: string, text: string, sourceLanguage?: string): string {
    const glossary = Object.entries(this.config.glossary?.[language] ?? {})
      .filter(([term]) => text.includes(term))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const source = JSON.stringify([
      CACHE_VERSION,
      this.config.openaiModel || DEFAULT_MODEL,
      this.config.sourceLanguage ?? sourceLanguage ?? null,
      glossary,
      kind,
      text,
    ]);
    return crypto.createHash('sha256').update(source).digest('hex').slice(0, 32);
  }
}
