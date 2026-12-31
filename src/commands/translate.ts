import * as fs from 'fs-extra';
import * as path from 'path';
import { escape, glob } from 'glob';
import chalk from 'chalk';
import ora from 'ora';
import pLimit from 'p-limit';
import boxen from 'boxen';
import { TranslatorConfig, FileTranslationResult, TranslationStats } from '../types';
import { getModelWarning, loadConfig } from '../utils/config';
import { SegmentCache } from '../utils/cache';
import { calculateCost, estimateUsage, formatCost } from '../utils/pricing';
import { Translator, collectKinds, toSourceText } from '../core/translator';
import { HtmlProcessor } from '../core/html-processor';

type ExtractedContent = Awaited<ReturnType<HtmlProcessor['extractTranslatableContent']>>;

export async function translateCommand(options: {
  config?: string;
  dryRun?: boolean;
  clearCache?: boolean;
  verbose?: boolean;
}): Promise<void> {
  const startTime = Date.now();
  let spinner = ora('Loading configuration...').start();

  try {
    // Load configuration
    const config = await loadConfig(options.config);
    spinner.succeed('Configuration loaded');

    const modelWarning = getModelWarning(config.openaiModel ?? '');
    if (modelWarning) console.warn(chalk.yellow(`⚠️  ${modelWarning}`));

    // Initialize cache
    const cache = new SegmentCache(config);

    if (options.clearCache) {
      spinner = ora('Clearing cache...').start();
      cache.clear();
      spinner.succeed('Cache cleared');
    }

    cache.initialize();

    // Find all HTML files
    spinner = ora('Scanning for HTML files...').start();
    const sourceDir = path.resolve(config.sourceDir);
    const htmlFiles = await glob('**/*.html', {
      cwd: sourceDir,
      ignore: [...(config.ignorePaths || []), ...getOwnOutputPatterns(config, sourceDir)],
    });

    if (htmlFiles.length === 0) {
      spinner.fail('No HTML files found');
      return;
    }

    spinner.succeed(`Found ${htmlFiles.length} HTML files`);

    // Dry run mode
    if (options.dryRun) {
      await performDryRun(htmlFiles, sourceDir, config, cache);
      return;
    }

    // Initialize translator
    const translator = new Translator(config, cache);

    // Set up parallel processing
    const limit = pLimit(config.parallel?.limit || 5);

    // Statistics
    const stats: TranslationStats = {
      totalFiles: htmlFiles.length * config.targetLanguages.length,
      successfulFiles: 0,
      failedFiles: 0,
      totalTokens: 0,
      estimatedCost: 0,
      duration: 0,
    };

    const results: FileTranslationResult[] = [];

    // Process each file for each language
    console.log(chalk.cyan('\n📝 Starting translation process...\n'));

    const tasks = [];
    for (const htmlFile of htmlFiles) {
      tasks.push(
        limit(async () => {
          const record = (result: FileTranslationResult) => {
            results.push(result);
            if (result.success) stats.successfulFiles++;
            else stats.failedFiles++;
            printProgress(htmlFile, result, stats, options.verbose || false);
          };

          try {
            // Parse HTML once, then translate for all languages in parallel
            const htmlContent = await fs.readFile(path.join(sourceDir, htmlFile), 'utf-8');
            const sharedProcessor = new HtmlProcessor(config);
            const extracted = await sharedProcessor.extractTranslatableContent(htmlContent, htmlFile);
            await Promise.all(
              config.targetLanguages.map(async targetLanguage => record(await translateFileWithExtracted(
                htmlFile, targetLanguage, sourceDir, extracted, sharedProcessor, config, translator
              )))
            );
          } catch (error) {
            // 読み込みや解析に失敗しても、ほかのページの処理は続ける
            config.targetLanguages.forEach(language => record({
              source: path.join(sourceDir, htmlFile),
              target: path.join(config.outputDir, language, htmlFile),
              language,
              success: false,
              error: error instanceof Error ? error.message : 'Unknown error',
            }));
          }

          // 途中で中断しても、翻訳済みの分は次回に使えるようにする
          cache.save();
        })
      );
    }

    // Wait for all translations to complete
    await Promise.all(tasks);

    // Calculate final statistics
    stats.duration = (Date.now() - startTime) / 1000;
    stats.totalTokens = translator.getTokensUsed();
    stats.estimatedCost = translator.estimateCost();

    // Display results
    displayResults(stats);

    // Save translation report
    await saveReport(results, stats, config.outputDir);

    // CIなどで失敗に気づけるようにする
    if (stats.failedFiles > 0) {
      console.error(chalk.red(`\n${stats.failedFiles} of ${stats.totalFiles} page(s) could not be translated.`));
      process.exitCode = 1;
    }

  } catch (error) {
    spinner.fail(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);
    process.exit(1);
  }
}

/** 出力先が原文のフォルダの中にあるとき、前回の出力をもう一度翻訳しないよう除外する */
function getOwnOutputPatterns(config: TranslatorConfig, sourceDir: string): string[] {
  return config.targetLanguages
    .map(language => path.relative(sourceDir, path.resolve(config.outputDir, language)))
    .filter(relative => relative && !relative.startsWith('..') && !path.isAbsolute(relative))
    .map(relative => `${escape(relative.split(path.sep).join('/'))}/**`);
}

function printProgress(htmlFile: string, result: FileTranslationResult, stats: TranslationStats, verbose: boolean): void {
  const progress = Math.round(((stats.successfulFiles + stats.failedFiles) / stats.totalFiles) * 100);
  const label = `${chalk.gray(htmlFile)} → ${chalk.cyan(result.language)}`;
  if (!result.success) {
    console.log(`${chalk.red('✗')} ${label} ${chalk.red(`Failed: ${result.error}`)}`);
    return;
  }
  const detail = verbose ? chalk.blue(` [${result.reusedCount ?? 0} reused, ${result.tokensUsed ?? 0} tokens]`) : '';
  console.log(`${chalk.green('✓')} ${label} ${chalk.gray(`(${progress}%)`)}${detail}`);
}

async function translateFileWithExtracted(
  htmlFile: string,
  targetLanguage: string,
  sourceDir: string,
  extracted: ExtractedContent,
  sharedProcessor: HtmlProcessor,
  config: TranslatorConfig,
  translator: Translator
): Promise<FileTranslationResult> {
  const sourcePath = path.join(sourceDir, htmlFile);
  const targetPath = path.join(config.outputDir, targetLanguage, htmlFile);

  try {
    const { translatable, mapping, processedHtml, page } = extracted;

    const { translations, untranslated, reusedCount, tokensUsed } = await translator.translateTexts(translatable, targetLanguage, mapping, page);

    const translatedHtml = await sharedProcessor.applyTranslations(processedHtml, translations, targetLanguage, htmlFile);

    await fs.ensureDir(path.dirname(targetPath));
    await fs.writeFile(targetPath, translatedHtml, 'utf-8');

    // 訳せなかった文はキャッシュされないので、次回の実行で再翻訳される
    if (untranslated.length > 0) {
      console.warn(chalk.yellow(`⚠️  ${htmlFile} → ${targetLanguage}: ${untranslated.length} text(s) left untranslated`));
    }

    return {
      source: sourcePath,
      target: targetPath,
      language: targetLanguage,
      success: true,
      tokensUsed,
      untranslatedCount: untranslated.length,
      reusedCount,
    };

  } catch (error) {
    return {
      source: sourcePath,
      target: targetPath,
      language: targetLanguage,
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

async function performDryRun(
  htmlFiles: string[],
  sourceDir: string,
  config: TranslatorConfig,
  cache: SegmentCache
): Promise<void> {
  const usage = { input: 0, cachedInput: 0, output: 0 };
  const known = new Set<string>();
  let total = 0;
  let pendingCount = 0;

  for (const htmlFile of htmlFiles) {
    const html = await fs.readFile(path.join(sourceDir, htmlFile), 'utf-8');
    const { mapping, page: context } = await new HtmlProcessor(config).extractTranslatableContent(html, htmlFile);
    const kinds = Array.from(collectKinds(mapping));
    for (const language of config.targetLanguages) {
      const pending: string[] = [];
      for (const [original, kind] of kinds) {
        const { text } = toSourceText(original, kind, context);
        const id = JSON.stringify([language, context.sourceLanguage, kind, text]);
        if (known.has(id) || config.glossary?.[language]?.[original] || cache.get(language, kind, text, context.sourceLanguage)) continue;
        known.add(id);
        pending.push(text);
      }
      const page = estimateUsage(pending);
      usage.input += page.input;
      usage.output += page.output;
      total += kinds.length;
      pendingCount += pending.length;
    }
  }

  const cost = calculateCost(config.openaiModel ?? '', usage);
  console.log(boxen(
    chalk.yellow.bold('🔍 DRY RUN MODE\n\n') +
    chalk.white('Files to translate: ') + chalk.cyan(htmlFiles.length) + '\n' +
    chalk.white('Target languages: ') + chalk.cyan(config.targetLanguages.join(', ')) + '\n' +
    chalk.white('Total operations: ') + chalk.cyan(htmlFiles.length * config.targetLanguages.length) + '\n' +
    chalk.white('Texts to translate: ') + chalk.cyan(pendingCount.toLocaleString()) +
    chalk.gray(` of ${total.toLocaleString()} (others are cached or repeated)`) + '\n\n' +
    chalk.gray('Estimated tokens: ~') + chalk.yellow((usage.input + usage.output).toLocaleString()) + '\n' +
    chalk.gray('Estimated cost: ~') + chalk.yellow(formatCost(cost)) + '\n' +
    chalk.gray('(reasoning tokens are not included)'),
    { padding: 1, margin: 1, borderStyle: 'round' }
  ));

  console.log(chalk.cyan('\nFiles to be translated:'));
  htmlFiles.forEach(file => {
    console.log(chalk.gray(`  - ${file}`));
  });
}

function displayResults(stats: TranslationStats): void {
  const successRate = Math.round((stats.successfulFiles / stats.totalFiles) * 100);

  console.log(boxen(
    chalk.green.bold('✨ Translation Complete!\n\n') +
    chalk.white('Total files: ') + chalk.cyan(stats.totalFiles) + '\n' +
    chalk.white('Successful: ') + chalk.green(stats.successfulFiles) + '\n' +
    chalk.white('Failed: ') + chalk.red(stats.failedFiles) + '\n' +
    chalk.white('Success rate: ') + (successRate >= 80 ? chalk.green : chalk.yellow)(`${successRate}%`) + '\n\n' +
    chalk.white('Tokens used: ') + chalk.cyan(stats.totalTokens.toLocaleString()) + '\n' +
    chalk.white('Estimated cost: ') + chalk.yellow(formatCost(stats.estimatedCost)) + '\n' +
    chalk.white('Duration: ') + chalk.cyan(`${stats.duration.toFixed(1)}s`),
    { padding: 1, margin: 1, borderStyle: 'round' }
  ));
}

async function saveReport(
  results: FileTranslationResult[],
  stats: TranslationStats,
  outputDir: string
): Promise<void> {
  const reportPath = path.join(outputDir, 'translation-report.json');
  const report = {
    timestamp: new Date().toISOString(),
    stats,
    results: results.map(r => ({
      ...r,
      source: path.relative(process.cwd(), r.source),
      target: path.relative(process.cwd(), r.target),
    })),
  };

  await fs.ensureDir(outputDir);
  await fs.writeJson(reportPath, report, { spaces: 2 });
  console.log(chalk.gray(`\nReport saved to: ${reportPath}`));
}