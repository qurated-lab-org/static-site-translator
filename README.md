# AI Static Translator

[![npm version](https://img.shields.io/npm/v/ai-static-translator.svg)](https://www.npmjs.com/package/ai-static-translator)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![pnpm](https://img.shields.io/badge/maintained%20with-pnpm-cc00ff.svg)](https://pnpm.io/)

Smart multi-language translator for static sites powered by OpenAI. Translate your entire static website to multiple languages in minutes with intelligent content preservation and SEO optimization.

## Features

- **3-Minute Setup**: Interactive wizard for instant configuration
- **Safety First**: Preserves code blocks, scripts, and styles perfectly
- **Cost-Efficient**: Smart caching system to minimize API costs
- **SEO Optimized**: Automatic hreflang tags and localized meta tags
- **Glossary Support**: Consistent translations for brand terms
- **Parallel Processing**: Fast translation with configurable concurrency
- **Dry Run Mode**: Preview operations without API calls
- **Detailed Reports**: Track translation progress and costs

## Installation

Requires **Node.js 22 or later**.

This package requires **pnpm** for development. For usage, you can run it directly with `npx`:

```bash
# Run directly without installation (recommended)
npx ai-static-translator init

# Or install globally with pnpm
pnpm add -g ai-static-translator

# Or install globally with npm
npm install -g ai-static-translator
```

## Quick Start

### 1. Initialize Configuration

Run the interactive setup wizard:

```bash
npx ai-static-translator init
```

The wizard will guide you through:
- Setting up source and output directories
- Configuring target languages
- Adding your OpenAI API key
- Optional glossary setup

### 2. Start Translation

After configuration, translate your site:

```bash
npx ai-static-translator translate

# Or with options
npx ai-static-translator translate --dry-run  # Preview without translating
npx ai-static-translator translate --verbose  # Show detailed output
npx ai-static-translator translate --clear-cache  # Clear cache before translating
```

## Configuration

The `translator.config.json` file supports these options:

```json
{
  "sourceDir": "./dist",
  "outputDir": "./dist-i18n",
  "sourceLanguage": "en",
  "targetLanguages": ["es", "fr", "de", "ja"],
  "openaiModel": "gpt-6-luna",
  "glossary": {
    "es": {
      "Acme Corp": "Acme Corp",
      "Dashboard": "Panel de Control"
    }
  },
  "cache": {
    "enabled": true,
    "directory": ".translator-cache"
  },
  "parallel": {
    "limit": 5
  },
  "seo": {
    "injectHreflang": true,
    "localizeMetaTags": true,
    "baseUrl": "https://example.com"
  },
  "safety": {
    "preserveCodeBlocks": true,
    "preserveScripts": true,
    "preserveStyles": true
  }
}
```

### Source language

Set `sourceLanguage` to the language your site is written in. If omitted, it is detected from the page text and the `lang` attribute. If neither is conclusive, the original page is listed only as `x-default` in the `hreflang` tags.

### URLs and hreflang

Set `seo.baseUrl` to your site's public URL. The generated tags assume that the original pages are served from the site root and translations from `/{language}/` (e.g. `/about/` and `/en/about/`).

- `hreflang` tags are generated per page, and `x-default` points to the original page
- Relative links to files and to pages that are not translated, and relative paths of images, stylesheets and scripts, are adjusted so that they still point to the original files. Paths built in JavaScript or external CSS are not changed
- Links to pages matched by `ignorePaths` keep their URL. If your site already has pages in another language that is not in `targetLanguages` (e.g. `/de/`), add `de/**` to `ignorePaths`
- `canonical` on translated pages is rewritten to point to the translated page itself
- The original pages are not modified, and output from a previous run is never translated again, even if `outputDir` is inside `sourceDir`. Add the same `hreflang` tags to them, because search engines require the links to be mutual

### What gets translated

- All visible text in the page body, plus `<title>` and description, keywords, Open Graph and Twitter Card meta tags
- `alt`, `title`, `placeholder` and `aria-label` attributes, and the labels of submit, reset and button inputs
- Text properties in JSON-LD, such as `name`, `headline` and `description`

Scripts, styles, SVG, `<pre>` and `<code>` are kept as they are. Add `data-no-translate` to an element to exclude it, or `data-translate` to translate its whole content as one unit.

## API Key Configuration

Set your OpenAI API key in one of these ways:

1. **During setup**: The wizard will save it to `.env`
2. **Environment variable**: `export OPENAI_API_KEY=sk-...`
3. **In config file**: Add `"openaiApiKey": "sk-..."` (not recommended)

### Caching

Translations are cached per sentence in `.translator-cache/segments-{language}.json`, so only new or changed text is sent to the API. Changing the model re-translates everything. Changing a glossary term re-translates only the text that contains it. Entries unused for 90 days are removed.

In CI, restore and save this directory between runs.

### Exit codes

The command exits with code 1 if any page could not be translated, for example because of an invalid API key or an exhausted credit balance. The remaining pages are still written. Text that could not be translated within a page is left in the original language and reported as a warning.

Translations that lost a tag or still contain words of the source language are retried automatically. For names, license numbers and other terms that must not vary, use the glossary.

## Advanced Usage

### Glossary Management

Create consistent translations for specific terms:

```json
{
  "glossary": {
    "ja": {
      "Sign Up": "登録",
      "Log In": "ログイン",
      "Acme Corp": "Acme Corp"
    }
  }
}
```

### Ignore Patterns

Exclude specific files or directories:

```json
{
  "ignorePaths": [
    "**/admin/**",
    "**/test/**",
    "**/*.min.html"
  ]
}
```

### Custom Model Selection

Use different OpenAI models for quality/cost balance:

```json
{
  "openaiModel": "gpt-6.1-terra"
}
```

`gpt-4o` and `gpt-4o-mini` will be shut down by OpenAI on 2027-01-14, and `gpt-4-turbo` was shut down on 2026-10-23. The CLI warns you if your configuration uses one of them.

## Tips for Best Results

1. **Structure Your HTML Properly**: Well-structured HTML with semantic tags produces better translations
2. **Use the Cache**: Keep the cache enabled to avoid retranslating unchanged content
3. **Test with Dry Run**: Always test with `--dry-run` first to estimate costs
4. **Set Up Glossary**: Define important terms upfront for consistency
5. **Monitor Costs**: Check the translation report for token usage and costs

## Development

This project uses **pnpm** as the package manager:

```bash
# Clone the repository
git clone https://github.com/qurated-lab-org/static-site-translator.git
cd static-site-translator

# Install dependencies (pnpm required)
pnpm install

# Build the project
pnpm run build

# Run the tests (no API calls)
pnpm test

# Run in development mode
pnpm run dev
```

## Example Output

After translation, your file structure will look like:

```
dist-i18n/
├── es/
│   ├── index.html
│   ├── about.html
│   └── products.html
├── fr/
│   ├── index.html
│   ├── about.html
│   └── products.html
├── de/
│   └── ...
└── translation-report.json
```

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request. Make sure to:

1. Use pnpm for dependency management
2. Follow the existing code style
3. Add tests for new features
4. Update documentation as needed

## License

MIT License - see [LICENSE](LICENSE) file for details.

## Acknowledgments

- Built with [Commander.js](https://github.com/tj/commander.js) for CLI
- Powered by [OpenAI API](https://openai.com/) for translations
- Uses [Cheerio](https://cheerio.js.org/) for HTML parsing

## Troubleshooting

### pnpm not found
This project requires pnpm. Install it with:
```bash
npm install -g pnpm
```

### API Key Issues
Ensure your OpenAI API key:
- Starts with `sk-`
- Has sufficient credits
- Has access to your chosen model

### Translation Quality
- Use glossary for consistent brand terms
- Choose `gpt-6.1-terra` for higher quality (higher cost)
- Review and adjust translations as needed

## Support

- [Report Issues](https://github.com/qurated-lab-org/static-site-translator/issues)
- [Discussions](https://github.com/qurated-lab-org/static-site-translator/discussions)
- Contact: info@quratedlab.com

---

Made by [Qurated Lab](https://github.com/qurated-lab-org)
