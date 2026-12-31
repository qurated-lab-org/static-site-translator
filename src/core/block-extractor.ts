import * as cheerio from 'cheerio';

// 文の途中に現れる要素。これらだけで構成された範囲は、分断せず1単位で翻訳する
const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img', 'input',
  'ins', 'kbd', 'mark', 'picture', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'source', 'span', 'strong',
  'sub', 'sup', 'svg', 'time', 'u', 'var', 'wbr',
]);

// 直下に文字が無くても、中のインライン要素ごとまとめて1単位とする要素
const BLOCK_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'td', 'th', 'dt', 'dd', 'blockquote', 'aside',
  'figcaption', 'caption', 'label', 'legend', 'summary', 'button',
]);

const SKIPPED_TAGS = new Set(['script', 'style', 'textarea', 'iframe', 'object', 'template']);

export const hasLetters = (text: string): boolean => /\p{L}/u.test(text);

/**
 * 翻訳単位を見つけて data-translate-key を付ける。
 * ブロック要素と地の文が混在する場合は、地の文を一時的な <span data-translate-unwrap> で囲む。
 */
export class BlockExtractor {
  constructor(
    private readonly $: cheerio.CheerioAPI,
    private readonly placeholders: ReadonlyMap<string, string>,
    private readonly register: (html: string) => string
  ) {}

  extract(): void {
    this.visit(this.$('body').get(0));
  }

  private visit(element: any): void {
    if (!element || SKIPPED_TAGS.has(element.name)) return;
    const $element = this.$(element);
    if (!hasLetters($element.text())) return;

    if ($element.attr('data-translate') !== undefined) {
      this.mark($element);
      return;
    }

    const nodes: any[] = $element.contents().toArray();
    const isWholeUnit = element.name !== 'body'
      && nodes.every(node => this.isInline(node))
      && (BLOCK_TAGS.has(element.name) || this.hasDirectText(nodes));
    if (isWholeUnit) {
      this.mark($element);
      return;
    }

    let run: any[] = [];
    for (const node of nodes) {
      if (this.isInline(node)) {
        run.push(node);
        continue;
      }
      this.processRun(run);
      run = [];
      if (node.type !== 'text' && node.type !== 'comment') this.visit(node);
    }
    this.processRun(run);
  }

  /** 連続するインラインのノードを処理する。地の文が無ければ要素ごとに別の単位とする */
  private processRun(nodes: any[]): void {
    if (!this.hasDirectText(nodes)) {
      nodes.filter(node => node.type === 'tag').forEach(node => this.visit(node));
      return;
    }
    const $wrapper = this.wrap(nodes);
    this.mark($wrapper);
  }

  /** 隣り合うノードを <span> で囲む。cheerioの before() はテキストノードに使えないため、直接つなぎ替える */
  private wrap(nodes: any[]): cheerio.Cheerio<any> {
    const [first, last] = [nodes[0], nodes[nodes.length - 1]];
    const { parent, prev } = first;
    const { next } = last;
    const $wrapper = this.$('<span data-translate-unwrap=""></span>').remove();
    const wrapper: any = $wrapper.get(0);

    parent.children.splice(parent.children.indexOf(first), nodes.length, wrapper);
    Object.assign(wrapper, { parent, prev, next, children: nodes });
    if (prev) prev.next = wrapper;
    if (next) next.prev = wrapper;
    nodes.forEach(node => { node.parent = wrapper; });
    first.prev = null;
    last.next = null;
    return $wrapper;
  }

  private mark($element: cheerio.Cheerio<any>): void {
    $element.attr('data-translate-key', this.register(($element.html() ?? '').trim()));
  }

  private hasDirectText(nodes: any[]): boolean {
    return nodes.some(node => node.type === 'text' && hasLetters(node.data));
  }

  private isInline(node: any): boolean {
    if (node.type === 'text') return true;
    if (node.type === 'comment') {
      const original = this.placeholders.get(`<!--${node.data}-->`);
      if (original === undefined) return true;
      return INLINE_TAGS.has(original.match(/^<([\w-]+)/)?.[1]?.toLowerCase() ?? '');
    }
    return INLINE_TAGS.has(node.name) && (node.children ?? []).every((child: any) => this.isInline(child));
  }
}

export function applyBlockTranslations($: cheerio.CheerioAPI, translations: Record<string, string>): void {
  $('[data-translate-key]').each((_, elem) => {
    const $elem = $(elem);
    const translation = translations[$elem.attr('data-translate-key') ?? ''];
    if (translation) {
      const original = $elem.html() ?? '';
      const leading = original.match(/^\s*/)?.[0] ?? '';
      const trailing = original.match(/\s*$/)?.[0] ?? '';
      $elem.html(leading + translation.trim() + trailing);
    }
    $elem.removeAttr('data-translate-key');
    if ($elem.attr('data-translate-unwrap') !== undefined) {
      $elem.replaceWith($elem.contents());
    }
  });
  $('[data-translate]').removeAttr('data-translate');
}
